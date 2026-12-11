import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ClerkLoaded,
  ClerkLoading,
  ClerkProvider,
  Show,
  UserButton,
  useAuth,
  useClerk,
  useSignIn,
  useUser,
} from '@clerk/react';
import { Eye, EyeOff, KeyRound, Mail, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { PublicAppConfig } from '../types/spot';
import { isValidEmail } from '../utils/spotFleet';

export interface ClerkSessionBridge {
  clerkEnabled: boolean;
  operatorEmail: string | null;
  getAuthToken: () => Promise<string | null>;
  userMenu: React.ReactNode;
  signOut: () => Promise<void>;
}

interface ClerkGateProps {
  children: (bridge: ClerkSessionBridge) => React.ReactNode;
}

interface ClerkErrorLike {
  code?: string;
  longMessage?: string;
  message?: string;
  errors?: Array<{ code?: string; longMessage?: string; message?: string }>;
}

function formatClerkError(err: unknown, fallback: string): string {
  if (!err) return fallback;
  if (typeof err === 'object') {
    const obj = err as ClerkErrorLike;
    const first = obj.errors?.[0] ?? obj;
    if (first.code === 'form_identifier_not_found') {
      return 'This email is not registered. Only users manually added in Clerk can sign in.';
    }
    if (first.code === 'form_password_incorrect') {
      return 'Incorrect email or password. Please try again.';
    }
    if (first.code === 'strategy_for_user_invalid') {
      return 'Password sign-in is not set for this user in Clerk Dashboard. Set a password for the user in Clerk to sign in directly.';
    }
    if (first.longMessage) return first.longMessage;
    if (first.message) return first.message;
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

type VerificationChannel = 'email_code' | 'phone_code' | 'totp';

function ClerkEmailSignInForm() {
  const clerk = useClerk();
  const { signIn, errors, fetchStatus } = useSignIn();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [verificationStep, setVerificationStep] = useState<{
    reason: 'client_trust' | 'second_factor';
    channel: VerificationChannel;
  } | null>(null);
  const [code, setCode] = useState('');
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const awaitingFinalizeRef = React.useRef(false);

  const isSubmitting = busy || fetchStatus === 'fetching';
  const hookError =
    errors?.fields?.identifier?.longMessage ||
    errors?.fields?.identifier?.message ||
    errors?.fields?.password?.longMessage ||
    errors?.fields?.password?.message ||
    errors?.fields?.code?.longMessage ||
    errors?.fields?.code?.message ||
    errors?.global?.[0]?.longMessage ||
    errors?.global?.[0]?.message ||
    null;
  const displayedError = localError || hookError;

  const finalizeCurrentSignIn = React.useCallback(async () => {
    if (!signIn) return;
    awaitingFinalizeRef.current = false;
    const finalizeRes = await signIn.finalize();
    if (finalizeRes.error) {
      setLocalError(
        formatClerkError(
          finalizeRes.error,
          'Signed in, but could not activate your session. Please try again.'
        )
      );
    }
  }, [signIn]);

  // Safety net: if Clerk updates signIn.status to 'complete' on the next render tick, auto-finalize immediately.
  useEffect(() => {
    if (awaitingFinalizeRef.current && signIn?.status === 'complete') {
      void finalizeCurrentSignIn();
    }
  }, [signIn?.status, finalizeCurrentSignIn]);

  const startSecondFactorOrTrust = async (
    reason: 'client_trust' | 'second_factor'
  ) => {
    if (!signIn) return;
    const factors =
      clerk.client?.signIn?.supportedSecondFactors?.length
        ? clerk.client.signIn.supportedSecondFactors
        : (signIn.supportedSecondFactors ?? []);

    const hasEmailCode = factors.some((f) => f.strategy === 'email_code');
    const hasPhoneCode = factors.some((f) => f.strategy === 'phone_code');
    const hasTotp = factors.some((f) => f.strategy === 'totp');

    if (hasEmailCode) {
      const sendRes = await signIn.mfa.sendEmailCode();
      if (sendRes.error) {
        setLocalError(
          formatClerkError(sendRes.error, 'Could not send verification code to your email.')
        );
        return;
      }
      setVerificationStep({ reason, channel: 'email_code' });
      setCode('');
      setInfo(
        reason === 'client_trust'
          ? `New browser check: Clerk sent a 6-digit code to ${email.trim()}.`
          : `Enter the 6-digit verification code sent to ${email.trim()}.`
      );
      return;
    }

    if (hasPhoneCode) {
      const sendRes = await signIn.mfa.sendPhoneCode();
      if (sendRes.error) {
        setLocalError(
          formatClerkError(sendRes.error, 'Could not send SMS verification code.')
        );
        return;
      }
      setVerificationStep({ reason, channel: 'phone_code' });
      setCode('');
      setInfo('Enter the 6-digit SMS verification code sent to your phone.');
      return;
    }

    if (hasTotp) {
      setVerificationStep({ reason, channel: 'totp' });
      setCode('');
      setInfo('Enter the 6-digit code from your authenticator app.');
      return;
    }

    setLocalError(
      reason === 'client_trust'
        ? 'Clerk Device Trust requires verifying this browser, but no email/phone verification factor is enabled. Turn off Client Trust in Clerk Dashboard → User & Authentication → Attack protection for direct password login.'
        : 'This account requires a second verification factor that is not supported in this form.'
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!signIn || isSubmitting) return;

    const cleanEmail = email.trim();
    if (!isValidEmail(cleanEmail)) {
      setLocalError('Enter a valid email address.');
      return;
    }
    if (!password) {
      setLocalError('Enter your password.');
      return;
    }

    setBusy(true);
    setLocalError(null);
    setInfo(null);
    awaitingFinalizeRef.current = true;

    try {
      const { error } = await signIn.password({
        emailAddress: cleanEmail,
        password,
      });

      if (error) {
        awaitingFinalizeRef.current = false;
        setLocalError(
          formatClerkError(error, 'Unable to sign in with these credentials.')
        );
        return;
      }

      const liveStatus = clerk.client?.signIn?.status ?? signIn.status ?? null;

      if (liveStatus === 'complete') {
        await finalizeCurrentSignIn();
        return;
      }

      if (liveStatus === 'needs_client_trust') {
        awaitingFinalizeRef.current = false;
        await startSecondFactorOrTrust('client_trust');
        return;
      }

      if (liveStatus === 'needs_second_factor') {
        awaitingFinalizeRef.current = false;
        await startSecondFactorOrTrust('second_factor');
        return;
      }

      if (liveStatus === 'needs_new_password') {
        awaitingFinalizeRef.current = false;
        setLocalError(
          'Clerk requires a new password for this account. Update the user password in Clerk Dashboard.'
        );
        return;
      }

      awaitingFinalizeRef.current = false;
      setLocalError(
        `Could not complete sign-in (Clerk status: ${liveStatus ?? 'unknown'}). Check that Email + Password is enabled in Clerk Dashboard.`
      );
    } catch (err) {
      awaitingFinalizeRef.current = false;
      setLocalError(
        formatClerkError(err, 'Unable to sign in with these credentials.')
      );
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!signIn || !verificationStep || isSubmitting) return;

    const trimmedCode = code.trim();
    if (!trimmedCode) {
      setLocalError('Enter the 6-digit verification code.');
      return;
    }

    setBusy(true);
    setLocalError(null);
    awaitingFinalizeRef.current = true;

    try {
      const res =
        verificationStep.channel === 'email_code'
          ? await signIn.mfa.verifyEmailCode({ code: trimmedCode })
          : verificationStep.channel === 'phone_code'
            ? await signIn.mfa.verifyPhoneCode({ code: trimmedCode })
            : await signIn.mfa.verifyTOTP({ code: trimmedCode });

      if (res.error) {
        awaitingFinalizeRef.current = false;
        setLocalError(
          formatClerkError(res.error, 'Invalid or expired verification code.')
        );
        return;
      }

      const liveStatus = clerk.client?.signIn?.status ?? signIn.status ?? null;
      if (liveStatus === 'complete') {
        await finalizeCurrentSignIn();
        return;
      }

      awaitingFinalizeRef.current = false;
      setLocalError(
        `Verification could not complete sign-in (Clerk status: ${liveStatus ?? 'unknown'}).`
      );
    } catch (err) {
      awaitingFinalizeRef.current = false;
      setLocalError(
        formatClerkError(err, 'Invalid or expired verification code.')
      );
    } finally {
      setBusy(false);
    }
  };

  const handleResendCode = async () => {
    if (!signIn || !verificationStep || isSubmitting) return;
    setBusy(true);
    setLocalError(null);
    try {
      const res =
        verificationStep.channel === 'email_code'
          ? await signIn.mfa.sendEmailCode()
          : verificationStep.channel === 'phone_code'
            ? await signIn.mfa.sendPhoneCode()
            : { error: null };
      if (res.error) {
        setLocalError(formatClerkError(res.error, 'Could not resend code.'));
      } else {
        setInfo('A fresh verification code has been sent.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleBackToCredentials = async () => {
    awaitingFinalizeRef.current = false;
    setVerificationStep(null);
    setCode('');
    setInfo(null);
    setLocalError(null);
    if (signIn) {
      await signIn.reset().catch(() => {});
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-2 text-slate-900 font-display text-lg font-bold tracking-tight">
            <ShieldCheck className="w-5 h-5 text-sky-700" />
            <span>SpotPulse</span>
          </div>
          <h1 className="text-xl font-semibold text-slate-900">
            {verificationStep ? 'Verify this browser' : 'Operator Sign In'}
          </h1>
          <p className="text-sm text-slate-500">
            {verificationStep
              ? 'One-time browser verification required by Clerk Client Trust.'
              : 'Sign in with your assigned email and password.'}
          </p>
        </div>

        {!verificationStep ? (
          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="signin-email"
                className="block text-sm font-medium text-slate-800"
              >
                Email address
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-slate-400 pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  id="signin-email"
                  type="email"
                  autoComplete="email"
                  placeholder="operator@company.com"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setLocalError(null);
                  }}
                  className="h-11 w-full rounded-lg border border-slate-300 bg-white pl-10 pr-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="signin-password"
                className="block text-sm font-medium text-slate-800"
              >
                Password
              </label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-slate-400 pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  id="signin-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  placeholder="Enter your password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setLocalError(null);
                  }}
                  className="h-11 w-full rounded-lg border border-slate-300 bg-white pl-10 pr-11 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-500 hover:text-slate-800 rounded-md cursor-pointer"
                >
                  {showPassword ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            {displayedError && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
              >
                {displayedError}
              </div>
            )}

            <button
              type="submit"
              disabled={!signIn || isSubmitting}
              className="h-11 w-full inline-flex items-center justify-center rounded-lg bg-sky-700 text-sm font-semibold text-white hover:bg-sky-800 disabled:opacity-60 transition-colors cursor-pointer"
            >
              {isSubmitting ? 'Signing in...' : 'Sign In'}
            </button>
          </form>
        ) : (
          <form onSubmit={handleVerifyCode} noValidate className="space-y-4">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs">
              <span className="font-mono text-slate-700 truncate">{email.trim()}</span>
              <button
                type="button"
                onClick={() => void handleBackToCredentials()}
                className="font-medium text-sky-700 hover:text-sky-900 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Back
              </button>
            </div>

            {info && <p className="text-xs text-slate-600">{info}</p>}

            <div className="space-y-1.5">
              <label
                htmlFor="signin-verify-code"
                className="block text-sm font-medium text-slate-800"
              >
                Verification code
              </label>
              <input
                id="signin-verify-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                placeholder="123456"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value);
                  setLocalError(null);
                }}
                className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 font-mono text-base tracking-widest tabular-nums text-slate-900 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
              />
            </div>

            {displayedError && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
              >
                {displayedError}
              </div>
            )}

            <button
              type="submit"
              disabled={!signIn || isSubmitting}
              className="h-11 w-full inline-flex items-center justify-center rounded-lg bg-sky-700 text-sm font-semibold text-white hover:bg-sky-800 disabled:opacity-60 transition-colors cursor-pointer"
            >
              {isSubmitting ? 'Verifying...' : 'Verify & Sign In'}
            </button>

            {verificationStep.channel !== 'totp' && (
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => void handleResendCode()}
                className="w-full text-center text-xs font-medium text-sky-700 hover:text-sky-900 cursor-pointer"
              >
                Resend code
              </button>
            )}
          </form>
        )}
      </div>
    </div>
  );
}

function ClerkAuthenticatedShell({
  children,
}: {
  children: (bridge: ClerkSessionBridge) => React.ReactNode;
}) {
  const { getToken } = useAuth();
  const { user } = useUser();
  const { signOut } = useClerk();

  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;
  const signOutRef = useRef(signOut);
  signOutRef.current = signOut;

  const email = user?.primaryEmailAddress?.emailAddress ?? null;

  const getAuthToken = useCallback(() => getTokenRef.current(), []);
  const handleSignOut = useCallback(async () => {
    await signOutRef.current({ redirectUrl: '/' });
  }, []);
  const userMenu = useMemo(() => <UserButton />, []);

  const bridge = useMemo<ClerkSessionBridge>(
    () => ({
      clerkEnabled: true,
      operatorEmail: email,
      getAuthToken,
      userMenu,
      signOut: handleSignOut,
    }),
    [email, getAuthToken, userMenu, handleSignOut]
  );

  return (
    <>
      <ClerkLoading>
        <div className="min-h-screen bg-slate-50 flex items-center justify-center">
          <p className="text-sm text-slate-500">Loading SpotPulse...</p>
        </div>
      </ClerkLoading>

      <ClerkLoaded>
        <Show when="signed-out">
          <ClerkEmailSignInForm />
        </Show>

        <Show when="signed-in">{children(bridge)}</Show>
      </ClerkLoaded>
    </>
  );
}

function PreviewEmailSignInScreen({
  awsConfigured,
  onEnterSandbox,
}: {
  awsConfigured: boolean;
  onEnterSandbox: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValidEmail(email)) {
      setError('Enter a valid email address.');
      return;
    }
    if (!password) {
      setError('Enter your password.');
      return;
    }
    setError(
      'Clerk keys are not active on the server. Add CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY in your environment variables (Settings → Secrets or Vercel Project Settings → Environment Variables) and redeploy.'
    );
  };

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-2 text-slate-900 font-display text-lg font-bold tracking-tight">
            <ShieldCheck className="w-5 h-5 text-sky-700" />
            <span>SpotPulse</span>
          </div>
          <h1 className="text-xl font-semibold text-slate-900">
            Operator Sign In
          </h1>
          <p className="text-sm text-slate-500">
            Sign in with your assigned email and password.
          </p>
        </div>

        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="preview-signin-email"
              className="block text-sm font-medium text-slate-800"
            >
              Email address
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-slate-400 pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                id="preview-signin-email"
                type="email"
                autoComplete="email"
                placeholder="operator@company.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setError(null);
                }}
                className="h-11 w-full rounded-lg border border-slate-300 bg-white pl-10 pr-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="preview-signin-password"
              className="block text-sm font-medium text-slate-800"
            >
              Password
            </label>
            <div className="relative">
              <KeyRound className="w-4 h-4 text-slate-400 pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                id="preview-signin-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder="Enter your password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setError(null);
                }}
                className="h-11 w-full rounded-lg border border-slate-300 bg-white pl-10 pr-11 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-500 hover:text-slate-800 rounded-md cursor-pointer"
              >
                {showPassword ? (
                  <EyeOff className="w-4 h-4" />
                ) : (
                  <Eye className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            className="h-11 w-full inline-flex items-center justify-center rounded-lg bg-sky-700 text-sm font-semibold text-white hover:bg-sky-800 transition-colors cursor-pointer"
          >
            Sign In
          </button>
        </form>

        {!awsConfigured && (
          <div className="pt-4 border-t border-slate-100 text-center">
            <button
              type="button"
              onClick={onEnterSandbox}
              className="text-xs font-medium text-slate-600 hover:text-slate-900 underline underline-offset-4 cursor-pointer"
            >
              Open Sandbox Preview
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function AccessDeniedScreen({
  email,
  message,
  onSignOut,
}: {
  email: string | null;
  message: string;
  onSignOut: () => Promise<void>;
}) {
  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex items-center gap-2.5 text-red-700">
          <ShieldAlert className="w-5 h-5 shrink-0" />
          <h1 className="text-base font-semibold text-slate-900">
            Access Restricted
          </h1>
        </div>
        <p className="text-sm text-slate-600 leading-relaxed">{message}</p>
        {email && (
          <p className="text-xs font-mono text-slate-500 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
            Signed in as: {email}
          </p>
        )}
        <button
          type="button"
          onClick={() => void onSignOut()}
          className="h-10 w-full rounded-lg bg-slate-900 text-xs font-semibold text-white hover:bg-slate-800 cursor-pointer"
        >
          Sign Out
        </button>
      </div>
    </div>
  );
}

export function ClerkGate({ children }: ClerkGateProps) {
  const [config, setConfig] = useState<PublicAppConfig | null>(null);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [sandboxEntered, setSandboxEntered] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('autostart') === '1';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    let active = true;
    const envKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY?.trim() || null;

    setBackendError(null);
    fetch('/api/config')
      .then(async (r) => {
        if (!r.ok) {
          throw new Error(`Backend API returned HTTP ${r.status} on /api/config.`);
        }
        return (await r.json()) as PublicAppConfig;
      })
      .then((data) => {
        if (!active) return;
        setConfig({
          clerkPublishableKey: data.clerkPublishableKey || envKey,
          clerkEnabled: Boolean(data.clerkEnabled && (data.clerkPublishableKey || envKey)),
          awsConfigured: Boolean(data.awsConfigured),
        });
      })
      .catch((err: unknown) => {
        if (!active) return;
        setBackendError(
          err instanceof Error
            ? err.message
            : 'Could not connect to the SpotPulse backend API.'
        );
        setConfig({
          clerkPublishableKey: envKey,
          clerkEnabled: Boolean(envKey),
          awsConfigured: false,
        });
      });

    return () => {
      active = false;
    };
  }, [retryTick]);

  const sandboxBridge = useMemo<ClerkSessionBridge>(
    () => ({
      clerkEnabled: false,
      operatorEmail: null,
      getAuthToken: async () => null,
      userMenu: (
        <button
          type="button"
          onClick={() => setSandboxEntered(false)}
          className="h-9 px-3 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
        >
          Sign Out
        </button>
      ),
      signOut: async () => {
        setSandboxEntered(false);
      },
    }),
    []
  );

  if (!config) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <p className="text-sm text-slate-500">Loading SpotPulse...</p>
      </div>
    );
  }

  if (backendError && !config.clerkEnabled) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-6 space-y-4">
          <div className="flex items-center gap-2.5 text-red-700">
            <ShieldAlert className="w-5 h-5 shrink-0" />
            <h1 className="text-base font-semibold text-slate-900">
              Backend API Unavailable
            </h1>
          </div>
          <p className="text-sm text-slate-600 leading-relaxed">
            {backendError} If you just updated environment variables or pushed code to Vercel, wait for the deployment to finish and click Retry.
          </p>
          <button
            type="button"
            onClick={() => {
              setConfig(null);
              setRetryTick((t) => t + 1);
            }}
            className="h-10 w-full rounded-lg bg-slate-900 text-xs font-semibold text-white hover:bg-slate-800 cursor-pointer"
          >
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  if (config.clerkEnabled && config.clerkPublishableKey) {
    return (
      <ClerkProvider publishableKey={config.clerkPublishableKey}>
        <ClerkAuthenticatedShell>{children}</ClerkAuthenticatedShell>
      </ClerkProvider>
    );
  }

  if (!sandboxEntered || config.awsConfigured) {
    return (
      <PreviewEmailSignInScreen
        awsConfigured={config.awsConfigured}
        onEnterSandbox={() => setSandboxEntered(true)}
      />
    );
  }

  return <>{children(sandboxBridge)}</>;
}
