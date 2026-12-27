import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Profile } from '../src/pages/Profile';

const { authFetch, completeStepUp, refreshUser, createPasskeyCredential, getPasskeyAssertion } = vi.hoisted(() => ({
  authFetch: vi.fn(),
  completeStepUp: vi.fn(),
  refreshUser: vi.fn(),
  createPasskeyCredential: vi.fn(),
  getPasskeyAssertion: vi.fn(),
}));

vi.mock('../src/auth/AuthContext', () => ({
  useAuth: () => ({
    user: {
      id: 'user-1',
      email: 'pat@example.com',
      firstName: 'Pat',
      lastName: 'Mfa',
      roles: ['Member'],
      hasPassword: false,
    },
    authFetch,
    refreshUser,
    clearSession: vi.fn(),
    completeStepUp,
  }),
}));

vi.mock('../src/lib/webauthn', () => ({
  isWebAuthnSupported: () => true,
  createPasskeyCredential,
  getPasskeyAssertion,
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    useOutletContext: () => ({
      currentOrg: { id: 'ws_1', name: 'Acme', slug: 'acme', role: 'Owner', currency: 'USD' },
      availableOrgs: [],
      userPermissions: [],
    }),
  };
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const stepUpRequired = () =>
  json(403, { code: 'mfa_step_up_required', detail: 'Step-up authentication is required for this operation.' });

function renderProfile() {
  return render(
    <MemoryRouter>
      <Profile />
    </MemoryRouter>,
  );
}

function stubProfileLoads(options: { totpConfigured: boolean; passkeys: unknown[] }) {
  authFetch.mockImplementation(async (url: string) => {
    if (url === '/api/auth/sessions') return json(200, []);
    if (url === '/api/security/capabilities') {
      return json(200, { mfaAvailable: true, enrolled: true });
    }
    if (url === '/api/auth/mfa/methods') {
      return json(200, {
        mfaEnabled: true,
        totpConfigured: options.totpConfigured,
        webAuthnConfigured: options.passkeys.length > 0,
        recoveryCodesRemaining: 8,
        methods: options.totpConfigured ? ['totp'] : ['webauthn'],
      });
    }
    if (url === '/api/auth/mfa/devices') return json(200, []);
    if (url === '/api/auth/mfa/webauthn/credentials') return json(200, options.passkeys);
    return json(404, {});
  });
}

async function confirmStepUp() {
  const code = await screen.findByPlaceholderText('123456');
  fireEvent.change(code, { target: { value: '654321' } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify & Continue' }));
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Profile adding a sign-in method', () => {
  it('asks to confirm an existing method before registering a passkey, and keeps the nickname', async () => {
    stubProfileLoads({ totpConfigured: true, passkeys: [] });
    vi.stubGlobal('prompt', vi.fn(() => 'MacBook Touch ID'));
    createPasskeyCredential.mockResolvedValue({ id: 'cred' });

    let optionCalls = 0;
    const completeBodies: unknown[] = [];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/sessions') return json(200, []);
      if (url === '/api/security/capabilities') return json(200, { mfaAvailable: true, enrolled: true });
      if (url === '/api/auth/mfa/methods') {
        return json(200, {
          mfaEnabled: true,
          totpConfigured: true,
          webAuthnConfigured: false,
          recoveryCodesRemaining: 8,
          methods: ['totp'],
        });
      }
      if (url === '/api/auth/mfa/devices') return json(200, []);
      if (url === '/api/auth/mfa/webauthn/credentials') return json(200, []);
      if (url === '/api/auth/mfa/webauthn/register/options') {
        optionCalls += 1;
        return optionCalls === 1 ? stepUpRequired() : json(200, { challenge: 'abc' });
      }
      if (url === '/api/auth/mfa/step-up/totp') {
        expect(JSON.parse(String(init?.body))).toEqual({ code: '654321' });
        return json(200, { accessToken: 'stepped-up' });
      }
      if (url === '/api/auth/mfa/webauthn/register/complete') {
        completeBodies.push(JSON.parse(String(init?.body)));
        return json(200, { id: 'pkey_1', nickname: 'MacBook Touch ID' });
      }
      return json(404, {});
    });

    renderProfile();
    fireEvent.click(await screen.findByRole('button', { name: /Add Passkey/ }));

    await screen.findByText('Confirm Identity');
    expect(screen.queryByText(/Failed to begin passkey registration/)).toBeNull();
    expect(window.prompt).toHaveBeenCalledTimes(1);

    await confirmStepUp();

    await waitFor(() => expect(completeBodies).toHaveLength(1));
    expect(completeBodies[0]).toMatchObject({ nickname: 'MacBook Touch ID' });
    expect(completeStepUp).toHaveBeenCalledWith('stepped-up');
    expect(window.prompt).toHaveBeenCalledTimes(1);
    expect(optionCalls).toBe(2);
  });

  it('asks a passkey-only user to confirm with the passkey before authenticator enrollment, then continues', async () => {
    getPasskeyAssertion.mockResolvedValue({ id: 'assertion' });
    let beginCalls = 0;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/sessions') return json(200, []);
      if (url === '/api/security/capabilities') return json(200, { mfaAvailable: true, enrolled: true });
      if (url === '/api/auth/mfa/methods') {
        return json(200, {
          mfaEnabled: true,
          totpConfigured: false,
          webAuthnConfigured: true,
          recoveryCodesRemaining: 0,
          methods: ['webauthn'],
        });
      }
      if (url === '/api/auth/mfa/devices') return json(200, []);
      if (url === '/api/auth/mfa/webauthn/credentials') {
        return json(200, [{ id: 'pkey_1', nickname: 'Phone', createdAt: '2026-01-01T00:00:00Z' }]);
      }
      if (url === '/api/auth/mfa/totp/enroll/begin') {
        beginCalls += 1;
        return beginCalls === 1
          ? stepUpRequired()
          : json(200, { sharedKey: 'abcd efgh', otpauthUrl: 'otpauth://totp/AccountGo:pat' });
      }
      if (url === '/api/auth/mfa/step-up/webauthn/options') return json(200, { challenge: 'step-up' });
      if (url === '/api/auth/mfa/step-up/webauthn/complete') {
        expect(JSON.parse(String(init?.body))).toEqual({ assertion: { id: 'assertion' } });
        return json(200, { accessToken: 'stepped-up' });
      }
      return json(404, {});
    });

    renderProfile();
    fireEvent.click(await screen.findByRole('button', { name: /Set Up Authenticator App/ }));

    await screen.findByText('Confirm Identity');
    expect(screen.queryByText(/Failed to initiate authenticator enrollment/)).toBeNull();
    expect(screen.queryByText('Unable to setup authenticator.')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Verify with Passkey / Security Key' }));

    expect(await screen.findByDisplayValue('abcd efgh')).toBeTruthy();
    expect(completeStepUp).toHaveBeenCalledWith('stepped-up');
    expect(beginCalls).toBe(2);
  });
});
