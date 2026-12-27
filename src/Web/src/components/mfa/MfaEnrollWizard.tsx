import React, { useState, useEffect, useMemo } from 'react';
import { AuthResponse, TotpBeginResponse, TotpConfirmResponse } from '../../types/auth';
import { QrCodeSvg } from './QrCodeSvg';
import {
  ShieldCheck,
  Copy,
  Check,
  Download,
  AlertTriangle,
  ArrowRight,
  ArrowLeft,
  Loader2,
  AlertCircle,
  Fingerprint,
  Smartphone,
} from 'lucide-react';
import { createPasskeyCredential, isWebAuthnSupported } from '../../lib/webauthn';

export type MfaEnrollMethod = 'totp' | 'passkey';

interface MfaEnrollWizardProps {
  /** If provided, enrollment is forced via this enroll-only token */
  enrollToken?: string;
  /** Session-authenticated fetch (Profile enroll). Required when enrollToken is absent. */
  authFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /**
   * Which Factor B methods this wizard may offer.
   * Profile typically passes `['totp']`; login forced-enroll omits this (defaults to both).
   */
  allowedMethods?: MfaEnrollMethod[];
  /** Establishes the session and routes onward. Awaited — the wizard stays locked until it settles. */
  onSuccess?: (authResponse: AuthResponse) => void | Promise<void>;
  onComplete?: () => void;
  onCancel?: () => void;
  /** Profile enrollment: an existing sign-in method must be confirmed before this wizard can continue. */
  onStepUpRequired?: () => void;
}

export const MfaEnrollWizard: React.FC<MfaEnrollWizardProps> = ({
  enrollToken,
  authFetch,
  allowedMethods,
  onSuccess,
  onComplete,
  onCancel,
  onStepUpRequired,
}) => {
  const methods = useMemo<MfaEnrollMethod[]>(() => {
    const requested = allowedMethods?.length
      ? allowedMethods
      : (['totp', 'passkey'] as MfaEnrollMethod[]);
    return requested.filter((method) => method !== 'passkey' || isWebAuthnSupported());
  }, [allowedMethods]);

  const totpAllowed = methods.includes('totp');
  const passkeyAllowed = methods.includes('passkey');
  const showMethodTabs = totpAllowed && passkeyAllowed;
  const [enrollMethod, setEnrollMethod] = useState<MfaEnrollMethod>(methods[0] ?? 'totp');
  const [step, setStep] = useState<1 | 2 | 3>(1); // 1 = QR/Key or Passkey, 2 = Verify code, 3 = Recovery codes
  const [sharedKey, setSharedKey] = useState<string>('');
  const [otpauthUrl, setOtpauthUrl] = useState<string>('');
  const [confirmCode, setConfirmCode] = useState<string>('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [fullAuthResponse, setFullAuthResponse] = useState<AuthResponse | null>(null);

  const [isLoading, setIsLoading] = useState<boolean>(totpAllowed);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isSigningIn, setIsSigningIn] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<boolean>(false);
  const [copiedCodes, setCopiedCodes] = useState<boolean>(false);
  const [acknowledgedCodes, setAcknowledgedCodes] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!methods.includes(enrollMethod)) {
      setEnrollMethod(methods[0] ?? 'totp');
    }
  }, [methods, enrollMethod]);

  const mfaFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (enrollToken) {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${enrollToken}`);
      if (!headers.has('Content-Type') && init?.body) {
        headers.set('Content-Type', 'application/json');
      }
      return fetch(url, { ...init, headers, credentials: 'include' });
    }
    if (authFetch) {
      return authFetch(url, init);
    }
    throw new Error('Missing authentication for MFA enrollment.');
  };

  const stepUpRequired = async (res: Response) => {
    if (enrollToken || !onStepUpRequired || res.status !== 403) return false;
    const err = await res.clone().json().catch(() => null);
    if (err?.code !== 'mfa_step_up_required') return false;
    onStepUpRequired();
    return true;
  };

  // Load TOTP key and URI when TOTP is an allowed method
  useEffect(() => {
    if (!totpAllowed) {
      setIsLoading(false);
      return;
    }

    let mounted = true;
    setIsLoading(true);
    (async () => {
      try {
        const res = await mfaFetch('/api/auth/mfa/totp/enroll/begin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });

        if (await stepUpRequired(res)) {
          if (mounted) setIsLoading(false);
          return;
        }

        if (!res.ok) {
          const err = await res.json().catch(() => null);
          throw new Error(err?.detail || err?.message || 'Failed to initiate authenticator enrollment.');
        }

        const data: TotpBeginResponse = await res.json();
        if (mounted) {
          setSharedKey(data.sharedKey);
          setOtpauthUrl(data.otpauthUrl);
          setIsLoading(false);
        }
      } catch (err: any) {
        if (mounted) {
          setErrorMessage(err.message || 'Unable to setup authenticator.');
          setIsLoading(false);
        }
      }
    })();

    return () => {
      mounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- begin once per enroll token / session
  }, [enrollToken, totpAllowed]);

  const copyKey = async () => {
    try {
      await navigator.clipboard.writeText(sharedKey.replace(/\s+/g, ''));
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2000);
    } catch {}
  };

  const copyAllCodes = async () => {
    try {
      await navigator.clipboard.writeText(recoveryCodes.join('\n'));
      setCopiedCodes(true);
      setTimeout(() => setCopiedCodes(false), 2000);
    } catch {}
  };

  const downloadCodes = () => {
    const content = `ACCOUNTGO EMERGENCY RECOVERY CODES\nGenerated: ${new Date().toISOString()}\n\nKeep these codes in a safe place. Each code can be used once to access your account if you lose your authenticator device.\n\n${recoveryCodes.join('\n')}\n`;
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `accountgo-recovery-codes-${new Date().toISOString().slice(0, 10)}.txt`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmCode.trim() || confirmCode.trim().length !== 6 || isSubmitting) return;

    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      const res = await mfaFetch('/api/auth/mfa/totp/enroll/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: confirmCode.trim() }),
      });

      if (await stepUpRequired(res)) {
        return;
      }

      const data: TotpConfirmResponse = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error((data as any)?.detail || (data as any)?.title || 'Invalid verification code.');
      }

      setRecoveryCodes(data.recoveryCodes || []);
      if (data.authResponse) {
        setFullAuthResponse(data.authResponse);
      }
      setStep(3);
    } catch (err: any) {
      setErrorMessage(err.message || 'Confirmation failed. Check the code and try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePasskeyEnroll = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setErrorMessage(null);
    let handedOff = false;

    try {
      const beginRes = await mfaFetch('/api/auth/mfa/webauthn/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });

      const options = await beginRes.json().catch(() => null);
      if (!beginRes.ok) {
        throw new Error(options?.detail || options?.title || 'Failed to initialize passkey registration.');
      }

      const attestation = await createPasskeyCredential(options);

      const completeRes = await mfaFetch('/api/auth/mfa/webauthn/register/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          attestation,
          nickname: 'Passkey',
        }),
      });

      const data = await completeRes.json().catch(() => null);
      if (!completeRes.ok) {
        throw new Error(data?.detail || data?.title || 'Passkey registration failed.');
      }

      if (data.recoveryCodes && data.recoveryCodes.length > 0) {
        setRecoveryCodes(data.recoveryCodes);
        if (data.authResponse) {
          setFullAuthResponse(data.authResponse);
        }
        setStep(3);
      } else if (data.authResponse && onSuccess) {
        setIsSigningIn(true);
        await onSuccess(data.authResponse);
        // Keep the button locked: the parent navigates away once the session hand-off completes.
        handedOff = true;
      } else if (onComplete) {
        onComplete();
      }
    } catch (err: any) {
      setIsSigningIn(false);
      setErrorMessage(err.message || 'Passkey registration failed.');
    } finally {
      if (!handedOff) setIsSubmitting(false);
    }
  };

  const handleFinish = async () => {
    if (isSubmitting) return;
    if (fullAuthResponse && onSuccess) {
      setIsSubmitting(true);
      setIsSigningIn(true);
      setErrorMessage(null);
      try {
        await onSuccess(fullAuthResponse);
      } catch (err: any) {
        setIsSigningIn(false);
        setIsSubmitting(false);
        setErrorMessage(err.message || 'We could not finish signing you in. Please try again.');
      }
    } else if (onComplete) {
      onComplete();
    }
  };

  if (isLoading) {
    return (
      <div className="flex flex-col items-center justify-center p-8 space-y-3">
        <Loader2 className="w-8 h-8 text-[var(--brand-primary)] animate-spin" />
        <span className="text-sm text-[var(--text-muted)]">Setting up secure authenticator...</span>
      </div>
    );
  }

  const progressInactive = 'bg-[var(--bg-subtle)]';
  const progressActive = 'bg-[var(--brand-primary)]';

  return (
    <div className="space-y-6 animate-fade-in max-w-md mx-auto">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="w-12 h-12 rounded-2xl bg-[var(--brand-primary)]/15 ring-1 ring-[var(--brand-ring)]/40 flex items-center justify-center shadow-lg shadow-[var(--brand-primary)]/20">
          <ShieldCheck className="w-6 h-6 text-[var(--brand-primary)]" />
        </div>

        {onCancel && step !== 3 && (
          <button
            type="button"
            onClick={onCancel}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-[var(--brand-subtle)] text-[var(--brand-primary)] ring-1 ring-[var(--brand-ring)]/30 hover:bg-[var(--brand-subtle)]/80 transition-all cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Cancel</span>
          </button>
        )}
      </div>

      {/* Progress Indicators */}
      <div className="flex items-center gap-2">
        <div className={`h-1.5 flex-1 rounded-full ${step >= 1 ? progressActive : progressInactive}`} />
        <div className={`h-1.5 flex-1 rounded-full ${step >= 2 ? progressActive : progressInactive}`} />
        <div className={`h-1.5 flex-1 rounded-full ${step >= 3 ? progressActive : progressInactive}`} />
      </div>

      {/* Error Alert */}
      {errorMessage && (
        <div
          role="alert"
          aria-live="assertive"
          className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-500/10 text-rose-600 text-xs font-medium ring-1 ring-rose-500/20 animate-fade-in"
        >
          <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <span className="flex-1">{errorMessage}</span>
        </div>
      )}

      {/* STEP 1: Method selection & Setup */}
      {step === 1 && (
        <div className="space-y-5">
          {/* Method selector tabs — only when both methods are allowed (login forced enroll) */}
          {showMethodTabs && (
            <div className="grid grid-cols-2 p-1 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-xs font-semibold">
              <button
                type="button"
                onClick={() => setEnrollMethod('totp')}
                className={`py-2 px-3 rounded-lg flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                  enrollMethod === 'totp'
                    ? 'bg-[var(--brand-primary)] text-[var(--brand-text)] shadow'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-main)]'
                }`}
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>Authenticator App</span>
              </button>
              <button
                type="button"
                onClick={() => setEnrollMethod('passkey')}
                className={`py-2 px-3 rounded-lg flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                  enrollMethod === 'passkey'
                    ? 'bg-[var(--brand-primary)] text-[var(--brand-text)] shadow'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-main)]'
                }`}
              >
                <Fingerprint className="w-3.5 h-3.5" />
                <span>Passkey / Key</span>
              </button>
            </div>
          )}

          {enrollMethod === 'passkey' && passkeyAllowed ? (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-main)]">
                  Register a Passkey
                </h2>
                <p className="text-xs sm:text-sm text-[var(--text-secondary)] leading-relaxed">
                  Use Touch ID, Face ID, Windows Hello, or a hardware security key (e.g. YubiKey) for fast, phishing-resistant logins.
                </p>
              </div>

              <div className="p-6 rounded-2xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] flex flex-col items-center justify-center text-center space-y-4 shadow-inner">
                <div className="w-16 h-16 rounded-full bg-[var(--brand-primary)]/10 flex items-center justify-center text-[var(--brand-primary)] ring-1 ring-[var(--brand-ring)]/30">
                  <Fingerprint className="w-9 h-9" />
                </div>
                <div className="space-y-1 max-w-xs">
                  <p className="text-sm font-semibold text-[var(--text-main)]">
                    Fast & Phishing-Resistant
                  </p>
                  <p className="text-xs text-[var(--text-muted)]">
                    You won't have to type 6-digit codes. Touch your fingerprint sensor or insert your key when signing in.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handlePasskeyEnroll}
                disabled={isSubmitting}
                className="w-full py-3.5 px-4 rounded-xl bg-[var(--brand-primary)] text-[var(--brand-text)] font-semibold text-sm flex items-center justify-center gap-2 shadow-lg shadow-[var(--brand-primary)]/25 hover:brightness-110 active:scale-[0.99] disabled:opacity-50 disabled:pointer-events-none transition-all cursor-pointer"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>{isSigningIn ? 'Signing you in...' : 'Registering Passkey...'}</span>
                  </>
                ) : (
                  <>
                    <Fingerprint className="w-4 h-4" />
                    <span>Register Passkey Now</span>
                  </>
                )}
              </button>
            </div>
          ) : (
            <div className="space-y-5">
              <div className="space-y-1.5">
                <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-main)]">
                  Scan QR Code
                </h2>
                <p className="text-xs sm:text-sm text-[var(--text-secondary)] leading-relaxed">
                  Scan this QR code with your authenticator app (such as Google Authenticator, Microsoft Authenticator, or 1Password).
                </p>
              </div>

              <div className="flex flex-col items-center justify-center p-4 rounded-2xl bg-white shadow-lg">
                <QrCodeSvg value={otpauthUrl} size={192} />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">
                  Or enter key manually
                </span>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={sharedKey}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[var(--bg-canvas)] text-xs font-mono font-medium text-[var(--text-main)] ring-1 ring-[var(--border-subtle)] focus:outline-none select-all"
                  />
                  <button
                    type="button"
                    onClick={copyKey}
                    className="px-3.5 py-2.5 rounded-xl bg-[var(--brand-subtle)] text-[var(--brand-primary)] hover:bg-[var(--brand-subtle)]/80 text-xs font-semibold flex items-center gap-1.5 ring-1 ring-[var(--brand-ring)]/30 transition-all cursor-pointer"
                  >
                    {copiedKey ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copiedKey ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setStep(2)}
                className="w-full py-3 px-4 rounded-xl bg-[var(--brand-primary)] text-[var(--brand-text)] font-semibold text-sm flex items-center justify-center gap-2 shadow-lg shadow-[var(--brand-primary)]/25 hover:brightness-110 active:scale-[0.99] transition-all cursor-pointer"
              >
                <span>Next: Verify Code</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* STEP 2: Enter code to confirm */}
      {step === 2 && (
        <form onSubmit={handleConfirm} className="space-y-5">
          <div className="space-y-1.5">
            <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-main)]">
              Verify Authenticator Code
            </h2>
            <p className="text-xs sm:text-sm text-[var(--text-secondary)] leading-relaxed">
              Enter the 6-digit code currently shown in your authenticator app to confirm setup.
            </p>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="confirm-code"
              className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider"
            >
              6-Digit Code
            </label>
            <input
              id="confirm-code"
              type="text"
              autoFocus
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={6}
              required
              value={confirmCode}
              onChange={(e) => setConfirmCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="123456"
              className="w-full py-3 text-center text-2xl font-bold font-mono tracking-widest rounded-xl bg-[var(--bg-canvas)] text-[var(--text-main)] ring-1 ring-[var(--border-subtle)] focus:ring-2 focus:ring-[var(--brand-primary)] focus:outline-none transition-all shadow-inner"
            />
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setStep(1)}
              className="py-3 px-4 rounded-xl bg-[var(--bg-subtle)] hover:bg-[var(--bg-surface-hover)] text-xs font-semibold text-[var(--text-secondary)] transition-colors cursor-pointer"
            >
              Back
            </button>
            <button
              type="submit"
              disabled={confirmCode.length !== 6 || isSubmitting}
              className="flex-1 py-3 px-4 rounded-xl bg-[var(--brand-primary)] text-[var(--brand-text)] font-semibold text-sm flex items-center justify-center gap-2 shadow-lg shadow-[var(--brand-primary)]/25 hover:brightness-110 active:scale-[0.99] disabled:opacity-50 disabled:pointer-events-none transition-all cursor-pointer"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Verifying...</span>
                </>
              ) : (
                <>
                  <span>Confirm & Enable</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </div>
        </form>
      )}

      {/* STEP 3: Show recovery codes */}
      {step === 3 && (
        <div className="space-y-5">
          <div className="space-y-1.5">
            <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-main)]">
              Save Your Recovery Codes
            </h2>
            <p className="text-xs sm:text-sm text-[var(--text-secondary)] leading-relaxed">
              If you lose access to your phone or authenticator app, these emergency codes are the <strong className="text-[var(--text-main)]">only way</strong> to access your workspace.
            </p>
          </div>

          <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-700 text-xs flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-600" />
            <span>
              Each recovery code can only be used once. They will <strong className="text-[var(--text-main)]">not</strong> be shown again after this step.
            </span>
          </div>

          {/* 10 codes in 2 columns */}
          <div className="p-4 rounded-2xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] grid grid-cols-2 gap-2 text-center font-mono text-sm font-semibold tracking-wider text-[var(--brand-primary)]">
            {recoveryCodes.map((code, idx) => (
              <div key={idx} className="p-1.5 rounded-lg bg-[var(--bg-subtle)] select-all">
                {code}
              </div>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={copyAllCodes}
              className="flex-1 py-2.5 px-3 rounded-xl bg-[var(--bg-subtle)] hover:bg-[var(--bg-surface-hover)] text-xs font-semibold text-[var(--text-main)] flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              {copiedCodes ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedCodes ? 'Copied All' : 'Copy All Codes'}</span>
            </button>
            <button
              type="button"
              onClick={downloadCodes}
              className="flex-1 py-2.5 px-3 rounded-xl bg-[var(--bg-subtle)] hover:bg-[var(--bg-surface-hover)] text-xs font-semibold text-[var(--text-main)] flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download .txt</span>
            </button>
          </div>

          <label className="flex items-start gap-2.5 text-xs text-[var(--text-secondary)] pt-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={acknowledgedCodes}
              onChange={(e) => setAcknowledgedCodes(e.target.checked)}
              className="mt-0.5 rounded bg-[var(--bg-canvas)] border-[var(--border-subtle)] text-[var(--brand-primary)] focus:ring-[var(--brand-primary)] focus:ring-offset-0"
            />
            <span>I have downloaded or stored these 10 recovery codes in a secure location.</span>
          </label>

          <button
            type="button"
            disabled={!acknowledgedCodes || isSubmitting}
            onClick={handleFinish}
            className="w-full py-3 px-4 rounded-xl bg-[var(--brand-primary)] text-[var(--brand-text)] font-semibold text-sm flex items-center justify-center gap-2 shadow-lg shadow-[var(--brand-primary)]/25 hover:brightness-110 active:scale-[0.99] disabled:opacity-50 disabled:pointer-events-none transition-all cursor-pointer"
          >
            {isSigningIn ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Signing you in...</span>
              </>
            ) : (
              <>
                <span>Done & Continue</span>
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
};
