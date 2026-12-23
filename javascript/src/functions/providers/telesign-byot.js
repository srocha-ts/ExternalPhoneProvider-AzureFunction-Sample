'use strict';

const { OUTCOME, ProviderResult, classifyFailure } = require('../providerResult');

// 290: SMS message in progress; 103: voice call in progress.
const SUCCESS = new Set(['290', '103']);
const BLOCKED = '3072';

const provider = Object.freeze({
    name: 'telesign-byot',
    authenticationMode: 'apiKey',
    credentialSpec: Object.freeze({
        mode: 'apiKey',
        identityKeyVaultSecretName: 'telesign-customer-id',
        keyVaultSecretName: 'telesign-api-key',
    }),

    createRequest({ channel, endpoint, delivery, credential }) {
        if (!['sms', 'voice'].includes(channel)) throw new Error('unsupported channel');
        if (typeof delivery.phoneNumber !== 'string'
            || !/^\+[1-9][0-9]{1,14}$/.test(delivery.phoneNumber)) {
            throw new Error('invalid recipient');
        }
        if (credential?.mode !== 'apiKey'
            || typeof credential.identity !== 'string' || !credential.identity.trim()
            || typeof credential.secret !== 'string' || !credential.secret.trim()) {
            throw new Error('invalid credential');
        }
        const body = new URLSearchParams({ phone_number: delivery.phoneNumber.slice(1) });
        if (channel === 'sms') {
            if (typeof delivery.message !== 'string' || !delivery.message.trim()) throw new Error('invalid message');
            body.set('message', delivery.message);
            body.set('message_type', 'MKT');
            const externalId = typeof delivery.correlationId === 'string' && delivery.correlationId
                ? delivery.correlationId : delivery.messageId;
            if (typeof externalId === 'string' && externalId) body.set('external_id', externalId);
        } else {
            if (typeof delivery.otp !== 'string' || !/^[0-9]+$/.test(delivery.otp)) throw new Error('invalid otp');
            body.set('verify_code', delivery.otp);
            if (typeof delivery.locale === 'string' && delivery.locale.trim()) {
                body.set('language', delivery.locale.trim());
            }
        }
        const basic = Buffer.from(`${credential.identity}:${credential.secret}`, 'utf8').toString('base64');
        return {
            url: endpoint,
            method: 'POST',
            headers: {
                Authorization: `Basic ${basic}`,
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
            },
            body: body.toString(),
        };
    },

    interpretResponse(response) {
        const payload = response.json && typeof response.json === 'object' && !Array.isArray(response.json)
            ? response.json : {};
        const statusObject = payload.status && typeof payload.status === 'object' && !Array.isArray(payload.status)
            ? payload.status : {};
        const code = typeof statusObject.code === 'number' && Number.isInteger(statusObject.code)
            ? String(statusObject.code) : 'UNKNOWN';
        const recognized = SUCCESS.has(code) || code === BLOCKED;
        const mappedOutcome = code === BLOCKED ? OUTCOME.BLOCK
            : recognized ? OUTCOME.CONTINUE : OUTCOME.FAIL;
        const outcome = response.ok ? mappedOutcome : OUTCOME.FAIL;
        return new ProviderResult({
            outcome,
            statusRecognized: recognized,
            providerHttpStatus: response.providerHttpStatus,
            providerMessageId: typeof payload.reference_id === 'string' ? payload.reference_id : null,
            providerStatusCode: code,
            providerStatusDescription: typeof statusObject.description === 'string'
                ? statusObject.description : null,
            failureReason: classifyFailure({
                providerHttpStatus: response.providerHttpStatus,
                outcome,
                statusRecognized: recognized,
                validJson: response.validJson,
            }),
        });
    },
});

module.exports = provider;
