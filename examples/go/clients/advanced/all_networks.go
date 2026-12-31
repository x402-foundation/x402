package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	x402http "github.com/x402-foundation/x402/go/v2/http"
	exactcanton "github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/client"
	cantonledger "github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
	exactcasper "github.com/x402-foundation/x402/go/v2/mechanisms/casper/exact/client"
	exactevm "github.com/x402-foundation/x402/go/v2/mechanisms/evm/exact/client"
	uptoevm "github.com/x402-foundation/x402/go/v2/mechanisms/evm/upto/client"
	exactsvm "github.com/x402-foundation/x402/go/v2/mechanisms/svm/exact/client"
	uptosvm "github.com/x402-foundation/x402/go/v2/mechanisms/svm/upto/client"
	cantonsigners "github.com/x402-foundation/x402/go/v2/signers/canton"
	casperSigners "github.com/x402-foundation/x402/go/v2/signers/casper"
	evmsigners "github.com/x402-foundation/x402/go/v2/signers/evm"
	svmsigners "github.com/x402-foundation/x402/go/v2/signers/svm"
)

/**
 * All Networks Client Example
 *
 * Demonstrates how to create a client that supports all available networks with
 * optional chain configuration via environment variables.
 *
 * New chain support should be added here in alphabetic order by network prefix
 * (e.g., "eip155" before "solana").
 */

func runAllNetworksExample(ctx context.Context, evmPrivateKey, svmPrivateKey, casperPrivateKey, cantonPrivateKey, url string) error {
	fmt.Println("📦 Creating client with all available networks...\n")

	// Create x402 client
	client := x402.Newx402Client()

	// Register EVM scheme if private key is provided
	if evmPrivateKey != "" {
		evmSigner, err := evmsigners.NewClientSignerFromPrivateKey(evmPrivateKey)
		if err != nil {
			return fmt.Errorf("failed to create EVM signer: %w", err)
		}
		client.Register("eip155:*", exactevm.NewExactEvmScheme(evmSigner, nil))
		client.Register("eip155:*", uptoevm.NewUptoEvmScheme(evmSigner, nil))
		fmt.Printf("✅ Registered EVM networks (eip155:*) — exact + upto\n")
	}

	// Register SVM scheme if private key is provided
	if svmPrivateKey != "" {
		svmSigner, err := svmsigners.NewClientSignerFromPrivateKey(svmPrivateKey)
		if err != nil {
			return fmt.Errorf("failed to create SVM signer: %w", err)
		}
		client.Register("solana:*", exactsvm.NewExactSvmScheme(svmSigner))
		client.Register("solana:*", uptosvm.NewUptoSvmScheme(svmSigner, nil))
		fmt.Printf("✅ Registered SVM networks (solana:*) — exact + upto\n")
	}

	// Register Casper scheme if private key is provided
	if casperPrivateKey != "" {
		casperAlgo := os.Getenv("CASPER_PRIVATE_KEY_ALGORITHM")
		casperSigner, err := casperSigners.NewClientSignerFromSecret(casperPrivateKey, casperAlgo)
		if err != nil {
			return fmt.Errorf("failed to create Casper signer: %w", err)
		}
		client.Register("casper:*", exactcasper.NewExactCasperScheme(casperSigner))
		fmt.Printf("✅ Registered Casper networks (casper:*) — exact\n")
	}

	// Register Canton scheme if private key is provided. The payer's participant
	// prepares the transfer and the payer signs it; the signed transaction
	// travels inline in the payload, so any facilitator can relay it onchain.
	if cantonPrivateKey != "" {
		cantonSigner, err := cantonsigners.NewClientSigner(cantonsigners.ClientSignerConfig{
			Ledger: cantonledger.Config{
				ParticipantURL: os.Getenv("CANTON_PARTICIPANT_URL"),
				Token:          os.Getenv("CANTON_TOKEN"),
				UserID:         os.Getenv("CANTON_USER_ID"),
				SynchronizerID: os.Getenv("CANTON_SYNCHRONIZER_ID"),
			},
			Scan:          cantonledger.ScanConfig{ScanURL: os.Getenv("CANTON_SCAN_URL")},
			Party:         os.Getenv("CANTON_PARTY"),
			PrivateKeyPEM: cantonPrivateKey,
		})
		if err != nil {
			return fmt.Errorf("failed to create Canton signer: %w", err)
		}
		client.Register("canton:*", exactcanton.NewExactCantonScheme(cantonSigner, nil))
		fmt.Printf("✅ Registered Canton networks (canton:*): exact\n")
	}

	// Wrap HTTP client with payment handling
	httpClient := x402http.Newx402HTTPClient(client)
	wrappedClient := x402http.WrapHTTPClientWithPayment(http.DefaultClient, httpClient)

	fmt.Printf("\n🌐 Making request to: %s\n\n", url)

	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return fmt.Errorf("failed to create request: %w", err)
	}

	start := time.Now()
	resp, err := wrappedClient.Do(req)
	if err != nil {
		return fmt.Errorf("request failed: %w", err)
	}
	defer resp.Body.Close()

	printDuration(start, "Request")
	if err := printResponse(resp, "Response with all networks"); err != nil {
		return err
	}

	// Extract and print payment details from headers
	printPaymentDetails(resp.Header)

	return nil
}

// printPaymentDetails extracts and prints payment settlement details from response headers
func printPaymentDetails(headers http.Header) {
	// Try v2 header first, then v1
	paymentHeader := headers.Get("PAYMENT-RESPONSE")
	if paymentHeader == "" {
		paymentHeader = headers.Get("X-PAYMENT-RESPONSE")
	}

	if paymentHeader == "" {
		return
	}

	// Decode base64
	decoded, err := base64.StdEncoding.DecodeString(paymentHeader)
	if err != nil {
		return
	}

	// Parse settlement response
	var settleResp x402.SettleResponse
	if err := json.Unmarshal(decoded, &settleResp); err != nil {
		return
	}

	fmt.Println("💰 Payment Details:")
	fmt.Printf("  Success: %v\n", settleResp.Success)
	if settleResp.ErrorReason != "" {
		fmt.Printf("  ErrorReason: %s\n", settleResp.ErrorReason)
	}
	if settleResp.Transaction != "" {
		fmt.Printf("  Transaction: %s\n", settleResp.Transaction)
	}
	fmt.Printf("  Network: %s\n", settleResp.Network)
	fmt.Printf("  Payer: %s\n", settleResp.Payer)
}
