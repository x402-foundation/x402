# Scheme: `auth-capture` on Card Networks

- **Status**: Draft
- **Version**: 0.4.0
- **Date**: 2026-12-10
- **Discussion**: [#wg-card-acceptance](https://x402workspace.slack.com/archives/C0BH70XKYHL) (x402 Foundation Slack)

## PCI DSS Notice and Disclaimer

> [!WARNING]
> **This scheme places the facilitator in scope of PCI DSS.** A facilitator that accepts card payments under this document receives cardholder data, decrypts it, and transmits it to a PSP. The [PCI Data Security Standard (PCI DSS)](https://www.pcisecuritystandards.org/standards/pci-dss/) applies to entities that store, process, or transmit cardholder data. A facilitator that processes only onchain payments enters the scope of PCI DSS when it adds support for this scheme.
>
> **The facilitator MUST comply with PCI DSS before it processes a card payment.** The facilitator is solely responsible for its compliance. This document does not specify how a facilitator achieves compliance. A facilitator MUST NOT present conformance to this document as evidence of PCI DSS compliance.
>
> **The authors, the contributors, and the x402 Foundation accept no responsibility or liability** for the PCI DSS compliance of an implementation, for its handling of card data, or for any resulting loss, to the extent that the law permits. They do not assess, certify, or endorse facilitators or wallets. This document does not provide legal, security, or compliance advice.
>
> [Section 10.1](#101-pci-dss-responsibilities) states the responsibilities of each party.

## Authors and Contributors

| Name | Affiliation | Email | GitHub |
|---|---|---|---|
| **Stefano Amorelli** (Working Group Chair) | | stefano@amorelli.tech | [@stefanoamorelli](https://github.com/stefanoamorelli) |
| **Carson Roscoe** (Working Group Co-Chair) | Coinbase | carson.roscoe@coinbase.com | [@CarsonRoscoe](https://github.com/CarsonRoscoe) |
| **Ryan Hubman** | American Express | | |
| **Steve Reis** | Block | | |
| **Surya Naragani** | Airwallex | | |
| **Terry Yin** | Airwallex | | |
| **Edson Flores** | American Express | | |
| **Matt Bodell** | American Express | | |
| **Adam Krochak** | American Express | | |
| **Steve Kaliski** | Stripe | | [@sjkaliski](https://github.com/sjkaliski) |
| **Erik Reppel** | | | [@erikreppel](https://github.com/erikreppel) |
| **Philippe d'Argent** | Coinbase | pdargent@icloud.com | [@phdargen](https://github.com/phdargen) |
| **Jay Mock** | PayPal | | |
| **Adithya Dinesh** | StarkWare | | [@RealAdii](https://github.com/RealAdii) |
| **Akira Toyoshima** | | | [@rrrrayyyy](https://github.com/rrrrayyyy) |
| **Tejaswi Naidu** | RankSaga Ltd | | [@frostyhand](https://github.com/frostyhand) |
| **Gavin Shenker** | Visa | | |

## Abstract

This document defines how a client pays an x402 resource server with a payment card. It binds the `auth-capture` scheme to card networks. The client sends the resource server an encrypted card or a token that represents a card. The facilitator obtains an authorization from the card issuer before the resource server returns the resource. The resource server then instructs the facilitator to capture or void the payment. This scheme places the facilitator in scope of PCI DSS.

## 1. Introduction

The x402 protocol [[X402]] lets a resource server request payment for a resource. The `auth-capture` scheme [[AUTH-CAPTURE]] divides a payment into an authorization, which reserves funds, and a capture, which collects them. Card networks process payments in the same two steps.

This document specifies the messages that a client, a resource server, and a facilitator exchange to pay by card under the `auth-capture` scheme. It defines two methods for a client to present a card:

- `encrypted-card`: The client sends a card number or network token that its wallet has encrypted to the public key of the facilitator.
- `token-reference`: The client sends a token that a token provider has issued for the payment.

The facilitator processes both methods through the existing `/settle` endpoint. This document defines no additional facilitator endpoint for payments. [Section 5](#5-facilitator-encryption-keys) defines a well-known URI from which a wallet retrieves the encryption keys of a facilitator.

### 1.1. Scope

This document does not specify:

- how a wallet obtains a card, or how a cardholder authorizes an agent to spend;
- how a merchant stores a card or charges it for a subscription;
- how an issuer challenges a cardholder during authentication;
- how a merchant refunds a payment, answers a dispute, or receives a payout; or
- how any party achieves PCI DSS compliance.

[Appendix A](#appendix-a-use-cases) lists common card use cases and identifies the steps that this document covers.

## 2. Conventions and Terminology

### 2.1. Requirements Language

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [[RFC2119]] [[RFC8174]] when, and only when, they appear in all capitals, as shown here.

### 2.2. Terminology

This document uses the terms "client", "resource server", and "facilitator" as [[X402]] defines them. It also uses the following terms:

- **Authorization**: The step in which a card issuer reserves funds on the account of a cardholder for a stated amount and a limited time.
- **Capture**: The step in which a merchant collects all or part of an authorized amount.
- **Void**: The step in which a merchant releases an authorization without collecting funds.
- **Cryptogram**: A single-use value that a card network issues with a network token for one transaction.
- **Payment service provider (PSP)**: An entity that submits authorizations, captures, and voids to card networks. A facilitator can act as its own PSP.
- **Token provider**: An entity that issues a token for a card and resolves that token to the card during a payment.
- **Wallet**: A component that holds card data for a client and isolates that data from the agent.

## 3. Protocol Overview

```text
Wallet          Client         Resource Server       Facilitator        PSP
   |               |                  |                   |              |
   |               |-- (A) Request -->|                   |              |
   |               |<-- (B) Terms ----|                   |              |
   |<- (C) Terms --|                  |                   |              |
   |-------------------- (D) Get key -------------------->|              |
   |<--------------------- JWK Set -----------------------|              |
   |--- (E) JWE -->|                  |                   |              |
   |               |-- (F) Payment -->|                   |              |
   |               |                  |-- (G) Authorize ->|              |
   |               |                  |                   |- Authorize ->|
   |               |                  |                   |<- Approval --|
   |               |                  |<---- Success -----|              |
   |               |                  |--- (H) Capture -->|              |
   |               |                  |                   |-- Capture -->|
   |               |                  |                   |<- Success ---|
   |               |                  |<---- Success -----|              |
   |               |<- (I) Resource --|                   |              |
   |               |                  |                   |              |
```

Figure 1: Payment with an Encrypted Card

The flow illustrated in Figure 1 includes the following steps:

- (A) The client requests a resource from the resource server.
- (B) The resource server responds with its payment requirements ([Section 4](#4-payment-requirements)).
- (C) The client passes the payment requirements to its wallet.
- (D) The wallet retrieves the encryption keys of the facilitator, unless it has cached them ([Section 5](#5-facilitator-encryption-keys)).
- (E) The wallet encrypts the card and returns the resulting JWE to the client ([Section 6.2](#62-encrypted-card-payload)).
- (F) The client repeats its request and includes the payment payload.
- (G) The resource server asks the facilitator to authorize the payment. The facilitator decrypts the card and submits an authorization to the PSP ([Section 7.1](#71-authorize)).
- (H) The resource server prepares the resource and asks the facilitator to capture the payment. If the resource server cannot deliver the resource, it asks the facilitator to void the payment ([Section 7.2](#72-capture-and-void)).
- (I) The resource server returns the resource to the client.

A client that uses `token-reference` obtains a token from a token provider in place of steps (C) through (E).

A card issuer confirms that funds are available only when it approves an authorization, and an authorization reserves those funds. This binding therefore uses the `escrow` payment flow and does not use the `/verify` endpoint.

## 4. Payment Requirements

### 4.1. Network Identifiers

This document identifies a card network with a CAIP-2 identifier [[CAIP-2]] of the form `card:<card-network>`. For example, `card:visa`, `card:mastercard`, and `card:amex` identify the Visa, Mastercard, and American Express networks.

A resource server that accepts more than one card network MUST include one `accepts` entry for each network.

### 4.2. Common Members

The resource server sends a `PaymentRequirements` object with the following members:

- `scheme`: REQUIRED. The value MUST be `"auth-capture"`.
- `network`: REQUIRED. The identifier of the card network ([Section 4.1](#41-network-identifiers)).
- `amount`: REQUIRED. The amount to authorize, in minor units of the currency. The value MUST be a string that contains a positive decimal integer without leading zeros. [[ISO-4217]] defines the number of minor units for each currency. An implementation MUST NOT assume two decimal places.
- `asset`: REQUIRED. The [[ISO-4217]] alphabetic code of the currency.
- `payTo`: REQUIRED. The identifier that the facilitator has assigned to the merchant.
- `maxTimeoutSeconds`: REQUIRED. The maximum time, in seconds, that the client has to complete the payment. This value also limits the lifetime of an encrypted card ([Section 6.2](#62-encrypted-card-payload)).
- `extra`: REQUIRED. An object with the members that this section and Sections [4.3](#43-encrypted-card-members) and [4.4](#44-token-reference-members) define.

The `extra` object contains the following members for both methods:

- `paymentFlow`: REQUIRED. The value MUST be `"escrow"`.
- `assetTransferMethod`: OPTIONAL. The value MUST be `"encrypted-card"` or `"token-reference"`. If the resource server omits this member, the client uses `"encrypted-card"`.
- `facilitator`: REQUIRED. The HTTPS origin of the facilitator.
- `captureDeadline`: OPTIONAL. The Unix time, in seconds, after which the facilitator rejects a capture. When the resource server sends the payment requirements, the value MUST NOT be earlier than the current time plus `maxTimeoutSeconds`.

A resource server that accepts both methods MUST include one `accepts` entry for each method. A client MUST NOT combine members from different entries. The client MUST copy the entry that it selects to `accepted` without modification.

The following example requests an authorization of 1.00 USD on the Visa network:

```json
{
  "scheme": "auth-capture",
  "network": "card:visa",
  "amount": "100",
  "asset": "USD",
  "payTo": "merchant_1Nxyz",
  "maxTimeoutSeconds": 300,
  "extra": {
    "paymentFlow": "escrow",
    "assetTransferMethod": "encrypted-card",
    "facilitator": "https://facilitator.example",
    "keyIds": ["key-2026-12"],
    "proofTypes": ["cryptogram"]
  }
}
```

### 4.3. `encrypted-card` Members

For `encrypted-card`, the `extra` object also contains the following members:

- `keyIds`: REQUIRED. A non-empty array of the identifiers of the facilitator encryption keys. The wallet uses one of these keys ([Section 5](#5-facilitator-encryption-keys)).
- `proofTypes`: REQUIRED. A non-empty array of the card proofs that the facilitator accepts. Each value MUST be `"cryptogram"`, `"cvv"`, or `"none"`.

A facilitator that requires a cryptogram with each card advertises only `"cryptogram"`. A facilitator that accepts a network token without a proof also advertises `"none"`. A wallet MUST NOT send a proof of a type that `proofTypes` does not list.

### 4.4. `token-reference` Members

For `token-reference`, the `extra` object also contains the following members:

- `tokenProvider`: REQUIRED. The identifier of a token provider whose tokens the facilitator accepts.
- `merchantReference`: REQUIRED. The identifier that the token provider has assigned to the merchant. The client presents this value to the token provider when it requests a token.

## 5. Facilitator Encryption Keys

A facilitator MUST publish its encryption keys as a JWK Set [[RFC7517]] at the path `/.well-known/x402-card-keys` of the origin in `extra.facilitator`.

This document does not require a specific key encryption algorithm. The facilitator selects the algorithm of each key, and the `alg` parameter of the key identifies it. A facilitator can therefore adopt a new algorithm without a change to this document.

Each key in the set MUST have the following properties:

- The `use` parameter has the value `"enc"`.
- The `kid` parameter has a value that no other key in the set uses.
- The `alg` parameter identifies a public-key algorithm that the "JSON Web Signature and Encryption Algorithms" registry [[IANA-JOSE]] lists for JWE key management.
- The algorithm resists chosen-ciphertext attacks.
- The algorithm and the key length provide strong cryptography, as [[PCI-DSS]] defines that term.

For example, [[CARD-CHARGE]] encrypts network tokens with the algorithm `RSA-OAEP-256` [[RFC7518]]. A facilitator MAY publish keys for more than one algorithm. A facilitator that replaces an algorithm SHOULD publish keys for both algorithms until its wallets support the new one.

Before a wallet encrypts a card, it MUST perform the following steps in order:

1. The wallet checks that its trust policy permits it to send card data to the origin in `extra.facilitator`. The wallet MUST NOT infer this permission from the payment requirements or from a valid TLS certificate.
2. The wallet retrieves the JWK Set from that origin over HTTPS, or reads it from its cache. The wallet MUST NOT follow a redirect to a different origin.
3. The wallet finds the keys whose `kid` appears in `extra.keyIds`. If a cached set does not contain all of these keys, the wallet retrieves the set again.
4. The wallet selects one of these keys. The key MUST have the properties that this section requires. The wallet MUST support the algorithm, and the security policy of the wallet MUST accept the algorithm and the key length.

If any step fails, the wallet MUST NOT release the card. This document does not specify how a wallet establishes its trust policy.

A facilitator that rotates a key MUST publish the new key before it lists that key in `keyIds`. The facilitator MUST continue to accept credentials that wallets encrypted to the previous key until those credentials expire. A facilitator MAY withdraw a compromised key immediately. It then rejects credentials encrypted to that key with the error `card_key_unavailable`.

## 6. Payment Payload

### 6.1. Payment Identifier

The client MUST include a `paymentId` member in each payment payload. The `paymentId` identifies one payment from its authorization to its capture or void.

The client MUST generate a new, unpredictable `paymentId` for each payment. The value MUST contain 16 to 128 characters from the set `A-Z`, `a-z`, `0-9`, `-`, and `_`.

### 6.2. `encrypted-card` Payload

For `encrypted-card`, the `payload` object contains the following members:

- `paymentId`: REQUIRED. The payment identifier ([Section 6.1](#61-payment-identifier)).
- `encryptedPayload`: REQUIRED. A JWE in compact serialization [[RFC7516]].
- `network`: OPTIONAL. The card network. The value MUST equal the `<card-network>` part of the identifier in `accepted.network`.
- `panLastFour`: OPTIONAL. The last four digits of the card number, as the wallet displays them to the cardholder.
- `panExpirationMonth`: OPTIONAL. The expiry month of the card, as a string of two digits from `01` to `12`.
- `panExpirationYear`: OPTIONAL. The expiry year of the card, as a string of four digits.
- `billingAddress`: OPTIONAL. An object that contains any of the members `line1`, `line2`, `city`, `state`, `zip`, and `countryCode`. The `countryCode` is an ISO 3166-1 alpha-2 code.
- `cardholderFullName`: OPTIONAL. The full name of the cardholder.
- `paymentAccountReference`: OPTIONAL. The reference that links the network tokens of a card to its card number.

The JWE does not protect the optional members, and the agent and the resource server can read them. The resource server can use them for receipts, taxes, and customer support. The facilitator MAY pass `billingAddress` and `cardholderFullName` to the PSP for address verification. It MUST NOT use the optional members to identify the card.

The following example shows the `payload` object:

```json
{
  "paymentId": "pay_7d5d747be160e280504c099d984bcfe0",
  "encryptedPayload": "<compact JWE>",
  "network": "visa",
  "panLastFour": "4242",
  "panExpirationMonth": "06",
  "panExpirationYear": "2028",
  "billingAddress": {
    "zip": "94102",
    "countryCode": "US"
  },
  "cardholderFullName": "Jane Smith",
  "paymentAccountReference": "PAR9876543210987654321012345"
}
```

The wallet MUST create the JWE with the following protected header parameters:

- `alg`: REQUIRED. The value MUST equal the `alg` parameter of the key that the wallet selected.
- `enc`: REQUIRED unless the `alg` value specifies the content encryption. The value MUST be `"A256GCM"` [[RFC7518]].
- `kid`: REQUIRED. The value MUST equal the `kid` parameter of the key that the wallet selected.

The wallet also includes any header parameter that the `alg` value requires. The wallet MUST NOT include the `zip` parameter. The facilitator MUST select its private key by `kid` alone. It MUST NOT use a key or a URL that a `jwk`, `jku`, `x5c`, or `x5u` header parameter supplies.

The JWE plaintext is a JSON object with the following members. The `token`, `dynamicData`, and `card` members follow the EMV Secure Remote Commerce specifications [[EMV-SRC-API]].

- `token`: REQUIRED if `card` is absent. An object that contains a network token.
- `dynamicData`: REQUIRED if `token` is present. An object that contains the proof for the network token.
- `card`: REQUIRED if `token` is absent. An object that contains a card number.
- `programReferences`: OPTIONAL. An object with the references that a card network program requires with its token. Visa Intelligent Commerce and Mastercard Agent Pay are examples of such programs. The program defines the members of this object.
- `threeDS`: OPTIONAL. The result of a 3-D Secure authentication ([Section 6.4](#64-cardholder-authentication)).
- `paymentId`: REQUIRED. The value MUST equal `payload.paymentId`.
- `requirementsHash`: REQUIRED. The hash of the payment requirements that the client accepted.
- `exp`: REQUIRED. The Unix time, in seconds, at which the credential expires.

The plaintext MUST NOT contain both `card` and `token`, or both `card` and `dynamicData`.

The `token` object contains the following members:

- `paymentToken`: REQUIRED. The network token, as a string of 13 to 19 digits.
- `tokenExpirationMonth`: REQUIRED. The expiry month of the network token, as a string of two digits from `01` to `12`.
- `tokenExpirationYear`: REQUIRED. The expiry year of the network token, as a string of four digits.
- `eci`: REQUIRED if the card network returned one. The electronic commerce indicator.

The `dynamicData` object contains the following members:

- `dynamicDataType`: REQUIRED. The value MUST be `"CARD_APPLICATION_CRYPTOGRAM_SHORT_FORM"`, `"CARD_APPLICATION_CRYPTOGRAM_LONG_FORM"`, `"CARDHOLDER_AUTHENTICATION_CRYPTOGRAM"`, `"DYNAMIC_CARD_SECURITY_CODE"`, or `"NONE"`.
- `dynamicDataValue`: REQUIRED unless `dynamicDataType` is `"NONE"`. The cryptogram or the dynamic card security code for this transaction.
- `dynamicDataExpiration`: REQUIRED if the card network returned one. The Unix time, in seconds, at which `dynamicDataValue` expires.

The `card` object contains the following members:

- `primaryAccountNumber`: REQUIRED. The card number, as a string of 13 to 19 digits.
- `panExpirationMonth`: REQUIRED. The expiry month of the card, as a string of two digits from `01` to `12`.
- `panExpirationYear`: REQUIRED. The expiry year of the card, as a string of four digits.
- `cardSecurityCode`: REQUIRED. The static or dynamic card security code, as a string of three or four digits.

A wallet that does not know whether it holds a card number or a network token sends the number in `card`.

The type of proof in the plaintext MUST appear in `extra.proofTypes`. The three cryptogram values of `dynamicDataType` identify a proof of type `"cryptogram"`. A `cardSecurityCode` and the `dynamicDataType` value `"DYNAMIC_CARD_SECURITY_CODE"` identify a proof of type `"cvv"`. The value `"NONE"` identifies the type `"none"`. If `dynamicDataType` is `"CARDHOLDER_AUTHENTICATION_CRYPTOGRAM"`, the plaintext MUST contain `threeDS`, and `dynamicDataValue` MUST equal `threeDS.authenticationValue`.

The following example shows the plaintext for the payment requirements in [Section 4.2](#42-common-members):

```json
{
  "token": {
    "paymentToken": "<network token>",
    "tokenExpirationMonth": "12",
    "tokenExpirationYear": "2029",
    "eci": "05"
  },
  "dynamicData": {
    "dynamicDataType": "CARD_APPLICATION_CRYPTOGRAM_SHORT_FORM",
    "dynamicDataValue": "<cryptogram>",
    "dynamicDataExpiration": 1796904300
  },
  "paymentId": "pay_7d5d747be160e280504c099d984bcfe0",
  "requirementsHash": "Inpm0Gj1MbXwA9ZX7ipMJ71BE8ny-L1p2khNBAtP1m0",
  "exp": 1796904300
}
```

To compute `requirementsHash`, the wallet performs the following steps:

1. The wallet serializes the complete `accepted` object with the JSON Canonicalization Scheme [[RFC8785]].
2. The wallet computes the SHA-256 digest of the result.
3. The wallet encodes the digest as base64url without padding [[RFC4648]].

The wallet MUST set `exp` to a time no later than the current time plus `maxTimeoutSeconds`.

Many HTTP servers reject large header fields. The client SHOULD limit the encoded payment payload to 8 KiB.

### 6.3. `token-reference` Payload

For `token-reference`, the `payload` object contains the following members:

- `paymentId`: REQUIRED. The payment identifier ([Section 6.1](#61-payment-identifier)).
- `token`: REQUIRED. The token that the token provider issued to the client.

The following example shows the `payload` object:

```json
{
  "paymentId": "pay_7d5d747be160e280504c099d984bcfe0",
  "token": "<token from the token provider>"
}
```

The resource server can read the token. The token provider MUST restrict each token as follows:

- The token is valid for one payment.
- The token is valid only for the merchant that `extra.merchantReference` identifies.
- The token is valid only for the currency of the payment and for an amount that does not exceed `amount`.
- The token expires after a limited time.

A client MUST NOT send a token that lacks any of these restrictions.

### 6.4. Cardholder Authentication

An issuer can require proof that the cardholder has completed an authentication. A wallet that has completed a 3-D Secure authentication [[EMV-3DS]] for the merchant, amount, and currency of the payment MAY include the result in the JWE plaintext. A wallet that knows that the issuer requires authentication SHOULD complete it before the client sends the payment.

The `threeDS` object contains the following members:

- `version`: REQUIRED. The version of the 3-D Secure protocol.
- `authenticationValue`: REQUIRED. The authentication value that the issuer returned.
- `eci`: REQUIRED. The electronic commerce indicator that the authentication returned.
- `dsTransactionId`: REQUIRED. The transaction identifier that the directory server assigned.

The facilitator MUST pass these values to the PSP without modification. The issuer validates them when it processes the authorization.

If the issuer requires an authentication that the payment lacks, or rejects the authentication that the payment contains, the facilitator returns the error `card_authentication_required`. The client MAY then start a new payment with a new authentication result or select a different `accepts` entry.

## 7. Settlement

### 7.1. Authorize

When the resource server receives a payment payload, it MUST check that `accepted` equals the payment requirements that it sent. The resource server MUST NOT take the amount, the currency, or the merchant from the client.

The resource server then sends the payment payload to the `/settle` endpoint. It MUST NOT return the resource before the facilitator confirms the authorization.

To process an authorization request, the facilitator MUST ensure the following, in order:

1. The `accepted` object equals the `paymentRequirements` object that the resource server sent, and both conform to [Section 4](#4-payment-requirements). If `captureDeadline` is present, it has not passed. Otherwise, the facilitator returns `invalid_payment_requirements`.
2. The payload contains the members that the `assetTransferMethod` requires, and the `paymentId` conforms to [Section 6.1](#61-payment-identifier). Otherwise, the facilitator returns `invalid_payload`.
3. The facilitator has authenticated the resource server and has assigned `payTo` to it. For `token-reference`, `extra.merchantReference` identifies the same merchant as `payTo`. Otherwise, the facilitator returns `card_merchant_not_recognized`.
4. The request does not exceed the rate limits of the facilitator for the resource server ([Section 10.4](#104-card-testing)). Otherwise, the facilitator returns `card_rate_limited`.
5. The resource server has not used the `paymentId` before. Otherwise, the facilitator returns `card_payment_id_used`.
6. For `encrypted-card`, the facilitator holds the private key that `kid` identifies. Otherwise, the facilitator returns `card_key_unavailable`.
7. For `encrypted-card`, the JWE and its plaintext meet all of the following conditions. Otherwise, the facilitator returns `card_credential_invalid`.
   - The JWE header conforms to [Section 6.2](#62-encrypted-card-payload), its `kid` parameter appears in `extra.keyIds`, and its `alg` parameter equals the `alg` parameter of the key.
   - The JWE decrypts, and the plaintext conforms to [Section 6.2](#62-encrypted-card-payload).
   - The `paymentId` in the plaintext equals `payload.paymentId`.
   - The `requirementsHash` equals the hash that the facilitator computes from the `paymentRequirements` object that the resource server sent.
   - The `exp` time is in the future and is no later than the current time plus `maxTimeoutSeconds`. To allow for clock skew, the facilitator MAY accept a time that is outside either limit by up to 60 seconds.
   - No other payment has used the cryptogram.
   - The PSP supports the program that `programReferences` describes.
8. The card belongs to the card network in `network`. For `token-reference`, the facilitator performs this check only if the token provider reports the card network. Otherwise, the facilitator returns `card_network_mismatch`.
9. The request does not exceed the rate limits of the facilitator for the card ([Section 10.4](#104-card-testing)). Otherwise, the facilitator returns `card_rate_limited`.

If a check fails, the facilitator MUST NOT perform the remaining checks or contact the PSP.

If all checks succeed, the facilitator MUST record the `paymentId` and any cryptogram as used in one atomic operation and then submit an authorization for `amount` to the PSP. If a concurrent request has already recorded the `paymentId`, the facilitator returns `card_payment_id_used`. If a concurrent request has already recorded the cryptogram, the facilitator returns `card_credential_invalid`.

For `token-reference`, if the token provider rejects the token, the facilitator returns `card_credential_invalid`. The client can then start a new payment with a new token.

The facilitator MUST pass `programReferences` to the PSP without modification. If the plaintext contains a cryptogram, the facilitator MUST submit the `paymentToken` to the PSP as a network token.

The facilitator MUST classify the transaction according to the rules of the card network. It MUST NOT infer from the use of x402, or from the presence of an agent, whether the cardholder or the merchant initiated the transaction. If the PSP supports an x402 indicator, the facilitator SHOULD set it.

### 7.2. Capture and Void

After a successful authorization, the resource server sends a capture request or a void request to the `/settle` endpoint. The resource server MAY send this request before or after it responds to the client. If the resource server does not know the outcome of an authorization, it MAY send a void request.

The `payload` object of the request contains the following members:

- `type`: REQUIRED. The value MUST be `"capture"` or `"void"`.
- `paymentId`: REQUIRED. The identifier of the authorized payment.
- `amount`: REQUIRED if `type` is `"capture"`. The amount to capture, in minor units of the currency and in the format of `amount` in [Section 4.2](#42-common-members).

The resource server sets `accepted` to the payment requirements of the authorized payment.

The following example shows a `payload` object that captures 0.73 USD:

```json
{
  "type": "capture",
  "paymentId": "pay_7d5d747be160e280504c099d984bcfe0",
  "amount": "73"
}
```

To process a capture request or a void request, the facilitator MUST ensure the following, in order:

1. The payload contains the members that this section requires. Otherwise, the facilitator returns `invalid_payload`.
2. The facilitator has authenticated the resource server, and that resource server authorized the `paymentId` with the same `payTo`. For a void, the authorization can be pending. Otherwise, the facilitator returns `card_payment_not_found`.
3. The resource server has not captured or voided the payment. Otherwise, the facilitator returns `card_payment_closed`. If an earlier capture or void has an unknown outcome, the facilitator first determines that outcome with the PSP, and returns `settlement_pending` while the outcome remains unknown.
4. For a capture, `amount` is greater than zero and does not exceed the authorized amount. Otherwise, the facilitator returns `card_invalid_capture_amount`.
5. For a capture, the `captureDeadline` has not passed and the authorization has not expired. Otherwise, the facilitator returns `card_authorization_expired`.

If all checks succeed, the facilitator MUST record the capture or the void in one atomic operation and then submit it to the PSP. If a concurrent request has already recorded a capture or a void, the facilitator returns `card_payment_closed`. If the PSP rejects the capture or the void, or if the facilitator knows that the PSP has not received it, the facilitator removes the record. If the outcome is unknown, the facilitator keeps the record until it determines the outcome.

If a void request refers to a pending authorization, the facilitator MUST ask the PSP for the outcome of that authorization before it records the void. If the authorization succeeded, the facilitator voids it. If the authorization failed, the facilitator returns `card_payment_not_found`. If the outcome is still unknown, the facilitator returns `settlement_pending`.

The resource server can capture or void a payment once. If the resource server captures less than the authorized amount, the facilitator MUST release the remainder.

The resource server SHOULD void a payment as soon as it determines that it will not capture the payment. If the resource server neither captures nor voids a payment, the authorization expires and the issuer releases the funds. The client takes no action.

Only the facilitator that authorized a payment can capture or void it. No public ledger records the state of a card payment, so another facilitator cannot read it. The resource server MUST send each capture request and void request to the facilitator that authorized the payment. A resource server that changes facilitators SHOULD first capture or void its open payments.

This document does not define a refund operation. The merchant funds each refund and issues it through its PSP.

### 7.3. Settlement Response

The facilitator responds with a `SettlementResponse` object [[X402]]. This document defines the following members for card payments:

- `transaction`: The identifier that the PSP assigned to the payment.
- `amount`: The amount that the issuer authorized or that the facilitator captured, in minor units of the currency. The facilitator omits this member in the response to a void.

The following example shows the response to a successful authorization:

```json
{
  "success": true,
  "transaction": "pi_3Nxyz",
  "network": "card:visa",
  "amount": "100"
}
```

If the facilitator cannot determine the outcome of an operation, it returns the error `settlement_pending` [[X402]]. If the PSP has not assigned an identifier to the payment, the facilitator MUST set `transaction` to the `paymentId`. The facilitator MUST NOT report an unknown outcome as a decline. The facilitator MUST determine the outcome with the PSP before it submits the same operation or a conflicting operation. If the facilitator knows that the PSP has not received the operation, for example because it could not connect to the PSP, it returns the error `unexpected_settle_error` [[X402]].

If a capture or a void fails, the authorization remains in effect and the resource server can send a new request. The facilitator MUST NOT report that it has released funds until the PSP confirms the release.

### 7.4. Duplicate Requests

The facilitator MUST NOT authorize a `paymentId` more than once, even if the first authorization failed or the facilitator uses a different PSP. To retry after a decline, the client MUST start a new payment with a new `paymentId` and a new credential.

The facilitator MUST retain each `paymentId`, and a keyed hash of each cryptogram, until both of the following conditions are true:

- The authorization has failed or expired, or the resource server has captured or voided the payment.
- The facilitator no longer accepts the credential, including during any clock skew that it allows.

If the client receives no response or the error `settlement_pending`, it MUST NOT assume that the issuer has not reserved funds.

While the outcome of an authorization is unknown, the resource server SHOULD return `settlement_pending` to the client and SHOULD NOT send new payment requirements for the same purchase.

A client or resource server that needs to repeat a request SHOULD use the `payment-identifier` extension [[PAYMENT-ID]]. With that extension, the facilitator returns its earlier response to a repeated request. The extension identifies one request and its retries. The `paymentId` identifies one payment across its authorization, capture, and void.

## 8. Facilitator Support

A facilitator advertises its support for this binding in its `/supported` response. The facilitator MUST include one `kinds` entry for each card network that it supports.

The `extra` object of each entry contains the following members:

- `facilitator`: REQUIRED. The HTTPS origin of the facilitator.
- `assetTransferMethods`: REQUIRED. An array of the methods that the facilitator supports.
- `keyIds`: REQUIRED if the facilitator supports `encrypted-card`. A non-empty array of the identifiers of the current encryption keys.
- `proofTypes`: REQUIRED if the facilitator supports `encrypted-card`. An array of the card proofs that the facilitator accepts.
- `tokenProviders`: REQUIRED if the facilitator supports `token-reference`. An array of the token providers whose tokens the facilitator accepts.

The following example shows a `/supported` response:

```json
{
  "kinds": [
    {
      "x402Version": 2,
      "scheme": "auth-capture",
      "network": "card:visa",
      "extra": {
        "facilitator": "https://facilitator.example",
        "assetTransferMethods": ["encrypted-card", "token-reference"],
        "keyIds": ["key-2026-12"],
        "proofTypes": ["cryptogram", "cvv"],
        "tokenProviders": ["vault.example"]
      }
    }
  ],
  "extensions": ["payment-identifier"],
  "signers": {}
}
```

The resource server MUST copy `facilitator` and `keyIds` to its payment requirements without modification. The resource server MAY omit values from `proofTypes` but MUST NOT add values. For `token-reference`, the resource server sets `tokenProvider` to one of the values in `tokenProviders`.

## 9. Error Codes

This document uses the error codes `invalid_payment_requirements`, `invalid_payload`, `settlement_pending`, and `unexpected_settle_error` from [[X402]]. It defines the following additional error codes:

| Error Code | Description |
|---|---|
| `card_authentication_required` | The issuer requires cardholder authentication. |
| `card_authorization_expired` | The authorization or the `captureDeadline` has expired. |
| `card_credential_invalid` | The facilitator cannot decrypt or accept the credential. |
| `card_declined` | The issuer or the PSP declined the authorization. |
| `card_invalid_capture_amount` | The capture amount is zero or exceeds the authorized amount. |
| `card_key_unavailable` | The facilitator does not hold the key that the wallet used. |
| `card_merchant_not_recognized` | The facilitator has not assigned `payTo` to the resource server, or `merchantReference` identifies a different merchant. |
| `card_network_mismatch` | The card does not belong to the requested card network. |
| `card_payment_closed` | The resource server has already captured or voided the payment. |
| `card_payment_id_used` | The resource server has already used the `paymentId`. |
| `card_payment_not_found` | The resource server has no authorized payment with the `paymentId`. |
| `card_rate_limited` | The request exceeds a rate limit of the facilitator. |

The facilitator MUST return `card_declined` for each declined authorization, except when the issuer requires authentication. The facilitator MUST NOT include the decline reason, card data, or the PSP response in an error response.

## 10. Security Considerations

### 10.1. PCI DSS Responsibilities

PCI DSS [[PCI-DSS]] applies to entities that store, process, or transmit cardholder data. A facilitator that implements this scheme receives, decrypts, and transmits cardholder data, and is in scope of PCI DSS. The facilitator is responsible for its implementation, its PCI DSS assessment, the custody of its keys, and its service providers. A facilitator that delegates decryption to a service provider remains responsible for that provider. This document does not specify how the facilitator meets these responsibilities.

The wallet handles card data before it encrypts that data. The wallet provider is responsible for the security and the PCI DSS scope of the wallet.

The agent and the resource server handle an encrypted card or a restricted token. This document does not determine whether either party is in scope of PCI DSS. Each party SHOULD confirm its scope with its assessor or acquirer.

### 10.2. Protection of Card Data

The wallet MUST NOT disclose plaintext card data to the agent or to the resource server, except for the optional members that [Section 6.2](#62-encrypted-card-payload) defines outside the JWE. These members are personal data. A wallet SHOULD include only the members that the payment needs, and an implementation SHOULD NOT write them to logs. The facilitator MUST NOT disclose its private keys to the agent, to the wallet, or to the resource server.

HTTP servers and proxies often log header fields, and a header field can carry the payment payload. An implementation MUST NOT write the `encryptedPayload` value or the `token` value of a `token-reference` payload to logs, traces, retry queues, or caches.

After the authorization, the facilitator MUST NOT retain a card security code or a JWE that contains one.

A payment does not convey consent to store a card. The facilitator MUST NOT use a card for another payment unless the cardholder has agreed to that use by other means.

### 10.3. Key Substitution and Replay

A malicious resource server can place its own origin in `extra.facilitator` to obtain card data. A wallet prevents this attack when it applies its trust policy before it retrieves a key ([Section 5](#5-facilitator-encryption-keys)).

A malicious resource server can also attempt to reuse a credential, to increase the amount, or to present the credential for another merchant. The `requirementsHash` binds the credential to one set of payment requirements. The `paymentId` and `exp` members limit the credential to one payment and a short period.

The `requirementsHash` does not show that the client intended to pay the stated amount. The client SHOULD check the merchant and the amount before it asks the wallet for a credential.

### 10.4. Card Testing

An attacker can send stolen card numbers to a resource server to learn which cards an issuer approves. The facilitator MUST limit the rate of authorizations for each card and for each resource server. The facilitator MUST follow the retry limits of the card networks, and a new `paymentId` MUST NOT reset those limits.

The facilitator does not receive the network address of the client. A resource server SHOULD limit the rate of payment attempts from each client.

### 10.5. Cryptographic Algorithms

Cryptanalysis can weaken an algorithm after an operator deploys it. An implementation SHOULD permit its operator to add, disable, and replace key encryption algorithms without a change to its code. [[RFC7696]] provides guidance on algorithm agility.

An attacker can record an encrypted card and decrypt it after the algorithm fails. A card number remains valid for years, but a cryptogram is valid for one transaction. A wallet SHOULD select an algorithm that resists attacks by quantum computers if `extra.keyIds` identifies a key for one. A facilitator SHOULD replace its keys regularly. It SHOULD destroy each private key after the last credential that a wallet encrypted to that key expires.

The wallet relies on TLS to authenticate the JWK Set. An attacker who can forge a certificate for the facilitator can replace the keys and obtain card data. The facilitator and the wallet MUST follow the recommendations for TLS in BCP 195 [[RFC9325]]. A wallet MAY also pin the keys of each facilitator that its trust policy permits.

This document specifies AES-256-GCM for content encryption and SHA-256 for `requirementsHash`, because the wallet and the facilitator do not negotiate these algorithms.

## 11. References

### 11.1. Normative References

- **\[AUTH-CAPTURE\]** x402 Foundation, ["Scheme: auth-capture"](./scheme_auth_capture.md).
- **\[CAIP-2\]** Chain Agnostic Standards Alliance, ["Blockchain ID Specification"](https://github.com/ChainAgnostic/CAIPs/blob/main/CAIPs/caip-2.md).
- **\[EMV-3DS\]** EMVCo, ["EMV 3-D Secure Protocol and Core Functions Specification"](https://www.emvco.com/emv-technologies/3-d-secure/).
- **\[IANA-JOSE\]** IANA, ["JSON Object Signing and Encryption (JOSE)"](https://www.iana.org/assignments/jose/).
- **\[ISO-4217\]** ISO, ["Codes for the representation of currencies"](https://www.iso.org/iso-4217-currency-codes.html), ISO 4217.
- **\[PAYMENT-ID\]** x402 Foundation, ["Extension: payment-identifier"](../../extensions/payment_identifier.md).
- **\[PCI-DSS\]** PCI Security Standards Council, ["Payment Card Industry Data Security Standard (PCI DSS)"](https://www.pcisecuritystandards.org/standards/pci-dss/).
- **\[RFC2119\]** Bradner, S., ["Key words for use in RFCs to Indicate Requirement Levels"](https://www.rfc-editor.org/rfc/rfc2119), BCP 14, RFC 2119, March 1997.
- **\[RFC4648\]** Josefsson, S., ["The Base16, Base32, and Base64 Data Encodings"](https://www.rfc-editor.org/rfc/rfc4648), RFC 4648, October 2006.
- **\[RFC7516\]** Jones, M. and J. Hildebrand, ["JSON Web Encryption (JWE)"](https://www.rfc-editor.org/rfc/rfc7516), RFC 7516, May 2015.
- **\[RFC7517\]** Jones, M., ["JSON Web Key (JWK)"](https://www.rfc-editor.org/rfc/rfc7517), RFC 7517, May 2015.
- **\[RFC7518\]** Jones, M., ["JSON Web Algorithms (JWA)"](https://www.rfc-editor.org/rfc/rfc7518), RFC 7518, May 2015.
- **\[RFC8174\]** Leiba, B., ["Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words"](https://www.rfc-editor.org/rfc/rfc8174), BCP 14, RFC 8174, May 2017.
- **\[RFC8785\]** Rundgren, A., Jordan, B., and S. Erdtman, ["JSON Canonicalization Scheme (JCS)"](https://www.rfc-editor.org/rfc/rfc8785), RFC 8785, June 2020.
- **\[RFC9325\]** Sheffer, Y., Saint-Andre, P., and T. Fossati, ["Recommendations for Secure Use of Transport Layer Security (TLS) and Datagram Transport Layer Security (DTLS)"](https://www.rfc-editor.org/rfc/rfc9325), BCP 195, RFC 9325, November 2022.
- **\[X402\]** x402 Foundation, ["x402 Protocol Specification, Version 2"](../../x402-specification-v2.md).

### 11.2. Informative References

- **\[CARD-CHARGE\]** Visa, ["Card Network Charge Intent for HTTP Payment Authentication"](https://paymentauth.org/draft-card-charge-00.html), Internet-Draft, draft-card-charge-00.
- **\[EMV-SRC-API\]** EMVCo, ["EMV Secure Remote Commerce Specifications: API"](https://www.emvco.com/emv-technologies/secure-remote-commerce/), Version 1.6, October 2026.
- **\[RFC7696\]** Housley, R., ["Guidelines for Cryptographic Algorithm Agility and Selecting Mandatory-to-Implement Algorithms"](https://www.rfc-editor.org/rfc/rfc7696), BCP 201, RFC 7696, November 2015.

## Appendix A. Use Cases

This appendix is informative.

| Use Case | Steps That This Document Covers | Steps Outside This Document |
|---|---|---|
| A wallet that holds a card makes a one-time payment. | The client pays with `encrypted-card`. The client does not need an account with the merchant. | The wallet enrolls the card with a card network program. |
| An agent that cannot handle card data makes a one-time payment. | The client pays with `token-reference`. | The shopper enters the card on a page that the token provider hosts. The token provider issues a token to the client. |
| A shopper pays and saves the card. | The client pays with either method. | The shopper consents to storage, and the merchant or the token provider stores the card. |
| A shopper or an agent pays with a saved card. | The client pays with either method, a new `paymentId`, and a new credential. | The wallet or the token provider authenticates the agent and enforces spending limits. |
| A shopper starts a subscription. | The client makes the first payment with either method. | The shopper agrees to the recurring terms with the merchant. |
| A merchant charges a later subscription period. | None. | The merchant charges the stored card through its PSP. |
| An issuer requires authentication. | The facilitator returns `card_authentication_required`. The client starts a new payment that includes `threeDS`. | The issuer challenges the cardholder. |
| An authorization fails, or the merchant cannot deliver. | The client starts a new payment after a decline. The facilitator returns `settlement_pending` for an unknown outcome. The resource server voids a payment that it cannot fulfill. | The merchant refunds a captured payment through its PSP. |

## Appendix B. Document History

| Version | Date | Changes | Authors |
|---|---|---|---|
| 0.4.0 | 2026-12-10 | Added the `encrypted-card` and `token-reference` methods, facilitator key discovery, 3-D Secure results, ordered checks, error codes, use cases, and the PCI DSS notice. Required facilitators to reject duplicate requests. Removed the open items, the SDK examples, the follow-up list, and the requirement for a specific key encryption algorithm. | Stefano Amorelli, Carson Roscoe, Steve Reis, Surya Naragani |
| 0.3.0 | 2026-11-16 | Separated the `paymentId` of a payment from the `payment-identifier` of a request. | Carson Roscoe |
| 0.2.0 | 2026-10-06 | Reduced the document to the base binding. | Stefano Amorelli |
| 0.1.0 | 2026-08-08 | Published the initial draft. | Stefano Amorelli |

[AUTH-CAPTURE]: ./scheme_auth_capture.md
[CAIP-2]: https://github.com/ChainAgnostic/CAIPs/blob/main/CAIPs/caip-2.md
[CARD-CHARGE]: https://paymentauth.org/draft-card-charge-00.html
[EMV-3DS]: https://www.emvco.com/emv-technologies/3-d-secure/
[EMV-SRC-API]: https://www.emvco.com/emv-technologies/secure-remote-commerce/
[IANA-JOSE]: https://www.iana.org/assignments/jose/
[ISO-4217]: https://www.iso.org/iso-4217-currency-codes.html
[PAYMENT-ID]: ../../extensions/payment_identifier.md
[PCI-DSS]: https://www.pcisecuritystandards.org/standards/pci-dss/
[RFC2119]: https://www.rfc-editor.org/rfc/rfc2119
[RFC4648]: https://www.rfc-editor.org/rfc/rfc4648
[RFC7516]: https://www.rfc-editor.org/rfc/rfc7516
[RFC7517]: https://www.rfc-editor.org/rfc/rfc7517
[RFC7518]: https://www.rfc-editor.org/rfc/rfc7518
[RFC7696]: https://www.rfc-editor.org/rfc/rfc7696
[RFC8174]: https://www.rfc-editor.org/rfc/rfc8174
[RFC8785]: https://www.rfc-editor.org/rfc/rfc8785
[RFC9325]: https://www.rfc-editor.org/rfc/rfc9325
[X402]: ../../x402-specification-v2.md
