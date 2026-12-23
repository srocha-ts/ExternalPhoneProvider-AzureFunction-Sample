'use strict';

const { test, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { CompactEncrypt } = require('jose');
const { SecretClient } = require('@azure/keyvault-secrets');
const { OtpDelivery } = require('../src/functions/delivery');
const { OUTCOME } = require('../src/functions/providerResult');
const providers = require('../src/functions/providers');
const provider = require('../src/functions/providers/telesign-byot');
const { CredentialTokenService, credentialTokenService } = require('../src/functions/credentials');

const SETUP = path.join(__dirname, '../../setup/providers');
const credential = Object.freeze({ mode: 'apiKey', identity: 'customer-id', secret: 'api-key' });
const baseDelivery = {
    phoneNumber: '+15551234567',
    message: 'Your code is 123456',
    otp: '123456',
    messageId: 'message-id',
    correlationId: 'correlation-id',
    locale: 'es-MX',
    riskContext: { scenario: 'signIn', ipAddress: '203.0.113.7' },
};
const build = ({ channel = 'sms', delivery = {}, cred = credential } = {}) => buildRaw(channel, delivery, cred);
const buildRaw = (channel, delivery, cred) => provider.createRequest({
    channel,
    endpoint: `https://rest-ww-ci.c11.telesign.com/v1/${channel === 'sms' ? 'messaging' : 'verify/call'}`,
    delivery: new OtpDelivery({ ...baseDelivery, channel, ...delivery }),
    credential: cred,
    env: {},
});
const form = (request) => Object.fromEntries(new URLSearchParams(request.body));
const response = (json, providerHttpStatus = 200, validJson = true) => ({
    json,
    providerHttpStatus,
    ok: providerHttpStatus >= 200 && providerHttpStatus < 300,
    validJson,
    elapsedMs: 1,
});

test('telesign-byot is registered and selectable case/space-insensitively', () => {
    assert.equal(providers.selectProvider('telesign-byot'), provider);
    assert.equal(providers.selectProvider(' TELESIGN-BYOT '), provider);
    assert.equal(providers.telesignByot, provider);
    assert.notEqual(providers.selectProvider('telesign'), provider);
    assert.equal(providers.selectProvider('telesign byot'), null);
});

test('telesign-byot declares apiKey auth matching the setup configuration', () => {
    assert.equal(provider.name, 'telesign-byot');
    assert.equal(provider.authenticationMode, 'apiKey');
    assert.ok(Object.isFrozen(provider) && Object.isFrozen(provider.credentialSpec));
    assert.deepEqual({ ...provider.credentialSpec }, {
        mode: 'apiKey',
        identityKeyVaultSecretName: 'telesign-customer-id',
        keyVaultSecretName: 'telesign-api-key',
    });

    const catalog = JSON.parse(fs.readFileSync(path.join(SETUP, 'catalog.json'), 'utf8'));
    const entry = catalog.providers.find((item) => item.id === 'telesign-byot');
    assert.ok(entry);
    const { deployment } = JSON.parse(fs.readFileSync(path.join(SETUP, entry.file), 'utf8'));
    assert.equal(deployment.providerName, provider.name);
    assert.deepEqual(deployment.languages, ['javascript']);
    assert.equal(deployment.tenantId, undefined);
    assert.deepEqual(deployment.authentication, { ...provider.credentialSpec });
    for (const route of Object.values(deployment.routes)) {
        assert.equal(route.smsEndpoint, 'https://rest-ww-ci.c11.telesign.com/v1/messaging');
        assert.equal(route.voiceEndpoint, 'https://rest-ww-ci.c11.telesign.com/v1/verify/call');
    }
});

test('rejects unsupported or missing channels', () => {
    for (const channel of ['email', 'SMS', '', undefined, null, 1]) {
        assert.throws(() => buildRaw(channel, {}, credential), /unsupported channel/);
    }
});

test('rejects invalid recipients', () => {
    for (const phoneNumber of [
        '15551234567', '+05551234567', '+1', '+1234567890123456', '+1 555 123 4567',
        '+1555123456a', '', undefined, null, 15551234567,
    ]) {
        assert.throws(() => build({ delivery: { phoneNumber } }), /invalid recipient/, String(phoneNumber));
    }
});

test('rejects missing, blank, non-string or non-apiKey credentials', () => {
    for (const cred of [
        undefined, null, {},
        { mode: 'apiKey', secret: 'api-key' },
        { mode: 'apiKey', identity: 'customer-id' },
        { mode: 'apiKey', identity: '', secret: 'api-key' },
        { mode: 'apiKey', identity: 'customer-id', secret: '' },
        { mode: 'apiKey', identity: '   ', secret: 'api-key' },
        { mode: 'apiKey', identity: 'customer-id', secret: ' \t\n' },
        { mode: 'apiKey', identity: 1, secret: 'api-key' },
        { mode: 'oauth', accessToken: 'token' },
        { mode: 'oauth', identity: 'customer-id', secret: 'api-key' },
    ]) {
        for (const channel of ['sms', 'voice']) {
            assert.throws(() => buildRaw(channel, {}, cred), /invalid credential/, JSON.stringify(cred));
        }
    }
});

test('uses Basic auth, form encoding and the configured endpoint for both channels', () => {
    const basic = `Basic ${Buffer.from('customer-id:api-key').toString('base64')}`;
    for (const channel of ['sms', 'voice']) {
        const request = build({ channel });
        assert.equal(request.method, 'POST');
        assert.equal(request.url, `https://rest-ww-ci.c11.telesign.com/v1/${channel === 'sms' ? 'messaging' : 'verify/call'}`);
        assert.deepEqual(request.headers, {
            Authorization: basic,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
        });
        assert.equal(typeof request.body, 'string');
        assert.equal(form(request).phone_number, '15551234567');
    }
});

test('SMS sends only phone_number, message, message_type=MKT and external_id', () => {
    assert.deepEqual(form(build()), {
        phone_number: '15551234567',
        message: 'Your code is 123456',
        message_type: 'MKT',
        external_id: 'correlation-id',
    });
});

test('SMS external_id falls back to messageId and is omitted when neither exists', () => {
    for (const correlationId of ['', undefined, null]) {
        assert.equal(form(build({ delivery: { correlationId } })).external_id, 'message-id');
    }
    assert.equal('external_id' in form(build({ delivery: { correlationId: '', messageId: '' } })), false);
});

test('SMS rejects a missing or blank message', () => {
    for (const message of ['', '   ', undefined, null, 42]) {
        assert.throws(() => build({ delivery: { message } }), /invalid message/);
    }
});

test('SMS message is form-encoded so it cannot inject fields', () => {
    const message = 'a&message_type=TRANS&phone_number=1 + ünïcödé = ✓';
    const request = build({ delivery: { message } });
    const fields = form(request);
    assert.equal(fields.message, message);
    assert.equal(fields.message_type, 'MKT');
    assert.equal(fields.phone_number, '15551234567');
    assert.equal(new URLSearchParams(request.body).getAll('message_type').length, 1);
});

test('voice sends phone_number, verify_code and language only', () => {
    assert.deepEqual(form(build({ channel: 'voice' })), {
        phone_number: '15551234567',
        verify_code: '123456',
        language: 'es-MX',
    });
});

test('voice omits language when the locale is missing or blank and trims it otherwise', () => {
    for (const locale of [undefined, null, '', '   ']) {
        assert.equal('language' in form(build({ channel: 'voice', delivery: { locale } })), false);
    }
    assert.equal(form(build({ channel: 'voice', delivery: { locale: ' en-US ' } })).language, 'en-US');
});

test('voice keeps leading zeros and rejects missing or non-numeric OTPs', () => {
    assert.equal(form(build({ channel: 'voice', delivery: { otp: '001234' } })).verify_code, '001234');
    for (const otp of [undefined, null, '', '  ', '12a4', '12 34', 1234]) {
        assert.throws(() => build({ channel: 'voice', delivery: { otp } }), /invalid otp/, String(otp));
    }
});

test('risk context is never forwarded', () => {
    for (const channel of ['sms', 'voice']) {
        const body = build({ channel }).body;
        assert.doesNotMatch(body, /originating_ip|account_lifecycle_event|203\.0\.113\.7|signIn/);
    }
});


test('290 (SMS) and 103 (voice) are recognized successes', () => {
    for (const code of [290, 103]) {
        const result = provider.interpretResponse(response({
            reference_id: 'REF123', status: { code, description: 'in progress' },
        }));
        assert.equal(result.outcome, OUTCOME.CONTINUE);
        assert.equal(result.statusRecognized, true);
        assert.equal(result.providerHttpStatus, 200);
        assert.equal(result.providerMessageId, 'REF123');
        assert.equal(result.providerStatusCode, String(code));
        assert.equal(result.providerStatusDescription, 'in progress');
        assert.equal(result.failureReason, null);
        assert.equal(result.httpStatus, 200);
    }
});

test('3072 is a recognized block returning 422', () => {
    const result = provider.interpretResponse(response({ reference_id: 'R', status: { code: 3072 } }));
    assert.equal(result.outcome, OUTCOME.BLOCK);
    assert.equal(result.statusRecognized, true);
    assert.equal(result.failureReason, 'provider_blocked');
    assert.equal(result.httpStatus, 422);
});

test('other status codes are unrecognized failures', () => {
    for (const code of [200, 203, 291, 3001, 10033, 0, -1]) {
        const result = provider.interpretResponse(response({ reference_id: 'R', status: { code } }));
        assert.equal(result.outcome, OUTCOME.FAIL, String(code));
        assert.equal(result.statusRecognized, false);
        assert.equal(result.providerStatusCode, String(code));
        assert.equal(result.failureReason, 'unrecognized_provider_status');
        assert.equal(result.httpStatus, 502);
    }
});

test('non-2xx HTTP fails even with a success or block code', () => {
    for (const [providerHttpStatus, httpStatus] of [[400, 400], [401, 400], [403, 400], [429, 429], [500, 502]]) {
        for (const code of [290, 103, 3072]) {
            const result = provider.interpretResponse(response({ status: { code } }, providerHttpStatus));
            assert.equal(result.outcome, OUTCOME.FAIL);
            assert.equal(result.providerHttpStatus, providerHttpStatus);
            assert.equal(result.failureReason, 'provider_http_error');
            assert.equal(result.httpStatus, httpStatus);
        }
    }
});

test('status.code must be an integer number inside a status object', () => {
    for (const status of [
        undefined, null, 'ok', 290, [], [{ code: 290 }],
        {}, { code: '290' }, { code: 290.5 }, { code: null }, { code: NaN },
    ]) {
        const result = provider.interpretResponse(response({ reference_id: 'R', status }));
        assert.equal(result.outcome, OUTCOME.FAIL, JSON.stringify(status));
        assert.equal(result.providerStatusCode, 'UNKNOWN');
        assert.equal(result.statusRecognized, false);
        assert.equal(result.failureReason, 'unrecognized_provider_status');
    }
});

test('non-string descriptions and reference IDs become null', () => {
    for (const reference_id of [undefined, null, 123, {}, ['R']]) {
        const result = provider.interpretResponse(response({
            reference_id, status: { code: 290, description: 42 },
        }));
        assert.equal(result.outcome, OUTCOME.CONTINUE);
        assert.equal(result.providerMessageId, null);
        assert.equal(result.providerStatusDescription, null);
    }
});

test('non-object payloads are treated as empty and fail safely', () => {
    for (const json of [undefined, null, 'text', 290, true, [], [{ status: { code: 290 } }]]) {
        const result = provider.interpretResponse(response(json));
        assert.equal(result.outcome, OUTCOME.FAIL, JSON.stringify(json));
        assert.equal(result.providerStatusCode, 'UNKNOWN');
        assert.equal(result.providerMessageId, null);
        assert.equal(result.failureReason, 'unrecognized_provider_status');
    }
});

test('invalid JSON is classified as invalid_provider_json', () => {
    for (const providerHttpStatus of [200, 500]) {
        const result = provider.interpretResponse(response(null, providerHttpStatus, false));
        assert.equal(result.outcome, OUTCOME.FAIL);
        assert.equal(result.failureReason, 'invalid_provider_json');
    }
});

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
let handler;
const originalLoad = Module._load;
const registration = mock.method(Module, '_load', function (name, ...args) {
    if (name === '@azure/functions') {
        return {
            app: {
                hook: { appStart: () => {}, appTerminate: () => {} },
                http: (_name, options) => { handler = options.handler; },
            },
        };
    }
    return originalLoad.call(this, name, ...args);
});
try {
    require('../src/functions/SendOtp');
} finally {
    registration.mock.restore();
}

const envKeys = [
    'EPP_DECRYPTION_KEY_PEM', 'KEY_VAULT_URL', 'EPP_PROVIDER_NAME', 'EPP_PROVIDER_AUTH_MODE',
    'EPP_PROVIDER_SMS_ENDPOINT', 'EPP_PROVIDER_VOICE_ENDPOINT', 'EPP_PROVIDER_TIMEOUT_MS',
    'EPP_ENCRYPTION_KEY_ID', 'AZURE_CLIENT_ID', 'EPP_PROVIDER_TENANT_ID', 'EPP_PROVIDER_SCOPE',
    'EPP_OUTBOUND_CLIENT_ID', 'EPP_OUTBOUND_MI_CLIENT_ID',
];
const secrets = { 'telesign-customer-id': 'PRIVATE-CUSTOMER', 'telesign-api-key': 'PRIVATE-KEY' };
let savedEnv;
let service;
let getSecret;
let fetchMock;
let records;

beforeEach(() => {
    savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    for (const key of envKeys) delete process.env[key];
    Object.assign(process.env, {
        EPP_DECRYPTION_KEY_PEM: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        KEY_VAULT_URL: 'https://unit-test.vault.azure.net',
        EPP_PROVIDER_NAME: 'telesign-byot',
        EPP_PROVIDER_AUTH_MODE: 'apiKey',
        EPP_PROVIDER_SMS_ENDPOINT: 'https://rest-ww-ci.c11.telesign.com/v1/messaging',
        EPP_PROVIDER_VOICE_ENDPOINT: 'https://rest-ww-ci.c11.telesign.com/v1/verify/call',
    });
    service = new CredentialTokenService();
    mock.method(credentialTokenService, 'getCredentials', (...args) => service.getCredentials(...args));
    mock.method(credentialTokenService, 'close', () => service.close());
    getSecret = mock.method(SecretClient.prototype, 'getSecret', async (name) => ({ value: secrets[name] }));
    fetchMock = mock.method(global, 'fetch', async (url) => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
            reference_id: 'TSREF0001',
            status: { code: String(url).endsWith('/messaging') ? 290 : 103, description: 'PRIVATE-STATUS' },
        }),
    }));
});

afterEach(() => {
    service.close();
    mock.restoreAll();
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

async function envelope(overrides = {}, delivery = {}) {
    const encryptedDeliveryContext = await new CompactEncrypt(Buffer.from(JSON.stringify({
        nonce: 'PRIVATE-NONCE',
        phoneNumber: '+15551234567',
        message: 'PRIVATE-MESSAGE 918273',
        otp: '918273',
        locale: 'en-US',
        ...delivery,
    }))).setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', kid: 'kid' }).encrypt(publicKey);
    return {
        type: 'microsoft.mfa.otpDeliver.v1',
        channel: 1,
        mode: 1,
        ttlSeconds: 60,
        correlationId: 'correlation-id',
        encryptedDeliveryContext,
        ...overrides,
    };
}

async function invoke(body) {
    records = [];
    const capture = (value) => records.push(JSON.parse(value));
    const result = await handler({
        headers: { get: () => null },
        text: async () => JSON.stringify(body),
    }, { invocationId: 'function-invocation-id', log: capture, warn: capture, error: capture });
    assert.equal(records.at(-1).eventName, 'request_completed');
    assert.equal(records.at(-1).httpStatus, result.status);
    // Logs must never contain secrets, OTP, phone number, message, auth header or provider text.
    assert.doesNotMatch(JSON.stringify(records), /PRIVATE|918273|15551234567|Basic |verify_code|phone_number/);
    return result;
}

const event = (name) => records.find((record) => record.eventName === name);

test('SendOtp delivers SMS and voice through telesign-byot with Key Vault credentials', async () => {
    const basic = `Basic ${Buffer.from('PRIVATE-CUSTOMER:PRIVATE-KEY').toString('base64')}`;
    for (const [channel, path, fields] of [
        [1, '/v1/messaging', { message: 'PRIVATE-MESSAGE 918273', message_type: 'MKT', external_id: 'correlation-id' }],
        [2, '/v1/verify/call', { verify_code: '918273', language: 'en-US' }],
    ]) {
        const result = await invoke(await envelope({ channel }));
        assert.equal(result.status, 200);
        assert.equal(result.jsonBody.nonce, 'PRIVATE-NONCE');
        const [url, request] = fetchMock.mock.calls.at(-1).arguments;
        assert.equal(String(url), `https://rest-ww-ci.c11.telesign.com${path}`);
        assert.equal(request.headers.Authorization, basic);
        assert.equal(request.headers['Content-Type'], 'application/x-www-form-urlencoded');
        assert.deepEqual(Object.fromEntries(new URLSearchParams(request.body)),
            { phone_number: '15551234567', ...fields });

        assert.equal(event('provider_selected').providerName, 'telesign-byot');
        assert.equal(event('provider_selected').providerAuthMode, 'apiKey');
        assert.equal(event('provider_credential_resolution_started').providerCredentialSource, 'key_vault');
        assert.ok(event('provider_credential_resolved'));
        assert.ok(event('provider_request_built'));
        assert.equal(event('provider_response_processed').providerMessageId, 'TSREF0001');
        assert.equal(event('provider_response_processed').providerOutcome, OUTCOME.CONTINUE);
    }
    assert.deepEqual(getSecret.mock.calls.map((call) => call.arguments[0]).sort(),
        ['telesign-api-key', 'telesign-api-key', 'telesign-customer-id', 'telesign-customer-id']);
});

test('SendOtp rejects an oauth auth-mode configuration before credentials or HTTP', async () => {
    process.env.EPP_PROVIDER_AUTH_MODE = 'oauth';
    const result = await invoke(await envelope());
    assert.equal(result.status, 502);
    assert.equal(event('request_failed').failureReason, 'authentication_mode_mismatch');
    assert.equal(getSecret.mock.callCount(), 0);
    assert.equal(fetchMock.mock.callCount(), 0);
});

test('SendOtp fails with credential_unavailable when a Key Vault secret is blank', async () => {
    for (const blank of ['telesign-customer-id', 'telesign-api-key']) {
        getSecret.mock.mockImplementation(async (name) => ({ value: name === blank ? '   ' : secrets[name] }));
        const result = await invoke(await envelope());
        assert.equal(result.status, 502);
        assert.equal(event('request_failed').failureStage, 'provider_credentials');
        assert.equal(event('request_failed').failureReason, 'credential_unavailable');
        assert.equal(fetchMock.mock.callCount(), 0);
    }
});

test('SendOtp maps a voice request without an OTP to request_build_failed', async () => {
    const result = await invoke(await envelope({ channel: 2 }, { otp: null }));
    assert.equal(result.status, 502);
    assert.equal(event('request_failed').failureReason, 'request_build_failed');
    assert.equal(fetchMock.mock.callCount(), 0);
});

test('SendOtp maps telesign-byot provider failures safely', async () => {
    for (const [status, text, expected, reason] of [
        [200, JSON.stringify({ status: { code: 3072 } }), 422, 'provider_blocked'],
        [200, JSON.stringify({ status: { code: 10033 } }), 502, 'unrecognized_provider_status'],
        [401, JSON.stringify({ status: { code: 290 } }), 400, 'provider_http_error'],
        [200, 'not json', 502, 'invalid_provider_json'],
    ]) {
        fetchMock.mock.mockImplementation(async () => ({ ok: status < 300, status, text: async () => text }));
        const result = await invoke(await envelope());
        assert.equal(result.status, expected, reason);
        assert.equal(event('request_failed').failureReason, reason);
    }
});
