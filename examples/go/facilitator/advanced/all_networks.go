package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/make-software/casper-go-sdk/v2/types/keypair"
	x402 "github.com/x402-foundation/x402/go/v2"
	cantonFacilitator "github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/facilitator"
	cantonledger "github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
	casperFacilitator "github.com/x402-foundation/x402/go/v2/mechanisms/casper/exact/facilitator"
	evm "github.com/x402-foundation/x402/go/v2/mechanisms/evm/exact/facilitator"
	uptoevm "github.com/x402-foundation/x402/go/v2/mechanisms/evm/upto/facilitator"
	svm "github.com/x402-foundation/x402/go/v2/mechanisms/svm/exact/facilitator"
	cantonsigners "github.com/x402-foundation/x402/go/v2/signers/canton"
	casperSigners "github.com/x402-foundation/x402/go/v2/signers/casper"
)

/**
 * All Networks Facilitator Example
 *
 * Demonstrates how to create a facilitator that supports all available networks with
 * optional chain configuration via environment variables.
 *
 * New chain support should be added here in alphabetic order by network prefix
 * (e.g., "eip155" before "solana").
 */

const (
	defaultPort = "4022"
)

func runAllNetworksExample(evmPrivateKey, svmPrivateKey, casperPrivateKey, cantonParty string) error {
	// Network configuration
	evmNetwork := x402.Network("eip155:84532")                            // Base Sepolia
	svmNetwork := x402.Network("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1") // Solana Devnet
	casperNetwork := x402.Network("casper:casper-test")                   // Casper Testnet
	cantonNetwork := x402.Network("canton:mainnet")                       // override with CANTON_NETWORK
	if v := os.Getenv("CANTON_NETWORK"); v != "" {
		cantonNetwork = x402.Network(v)
	}

	// Initialize signers based on available keys
	var evmSigner *facilitatorEvmSigner
	var svmSigner *facilitatorSvmSigner
	var casperSigner *casperSigners.FacilitatorSigner
	var cantonSigner *cantonsigners.FacilitatorSigner
	var err error

	if evmPrivateKey != "" {
		evmSigner, err = newFacilitatorEvmSigner(evmPrivateKey, DefaultEvmRPC)
		if err != nil {
			return fmt.Errorf("failed to create EVM signer: %w", err)
		}
	}

	if svmPrivateKey != "" {
		svmSigner, err = newFacilitatorSvmSigner(svmPrivateKey, DefaultSvmRPC)
		if err != nil {
			return fmt.Errorf("failed to create SVM signer: %w", err)
		}
	}

	if casperPrivateKey != "" {
		casperAlgo := os.Getenv("CASPER_PRIVATE_KEY_ALGORITHM")
		privKey, err := casperSigners.NewPrivateKeyFromSecret(casperPrivateKey, casperAlgo)
		if err != nil {
			return fmt.Errorf("failed to create Casper private key: %w", err)
		}
		casperSpeculativeRpcURL := os.Getenv("CASPER_SPECULATIVE_RPC_URL")
		casperSigner = casperSigners.NewFacilitatorSigner(
			casperSigners.FacilitatorSignerConfig{
				Keys:               map[string]keypair.PrivateKey{string(casperNetwork): *privKey},
				RpcURLs:            map[string]string{string(casperNetwork): DefaultCasperRPC},
				SpeculativeRpcURLs: map[string]string{string(casperNetwork): casperSpeculativeRpcURL},
			},
		)
	}

	// The Canton signer relays through a participant and pays the traffic. It
	// holds no payer key: it relays transactions the payer already signed.
	if cantonParty != "" {
		cantonSigner = cantonsigners.NewFacilitatorSigner(cantonsigners.FacilitatorSignerConfig{
			Ledger: cantonledger.Config{
				ParticipantURL: os.Getenv("CANTON_PARTICIPANT_URL"),
				Token:          os.Getenv("CANTON_TOKEN"),
				UserID:         os.Getenv("CANTON_USER_ID"),
				SynchronizerID: os.Getenv("CANTON_SYNCHRONIZER_ID"),
			},
			FacilitatorParties: []string{cantonParty},
		})
	}

	// Create facilitator
	facilitator := x402.Newx402Facilitator()

	// Register EVM scheme if signer is available (only explicitly specified networks)
	if evmSigner != nil {
		evmConfig := &evm.ExactEvmSchemeConfig{
			// Add trusted ERC-6492 factory addresses here (e.g. your chosen ERC-4337 smart wallet factory).
			// A non-empty slice enables smart wallet deployment; an empty slice denies all factory calls.
			EIP6492AllowedFactories: []string{},
		}
		facilitator.Register([]x402.Network{evmNetwork}, evm.NewExactEvmScheme(evmSigner, evmConfig))
		facilitator.Register([]x402.Network{evmNetwork}, uptoevm.NewUptoEvmScheme(evmSigner, nil))
	}

	// Register SVM scheme if signer is available (only explicitly specified networks)
	if svmSigner != nil {
		facilitator.Register([]x402.Network{svmNetwork}, svm.NewExactSvmScheme(svmSigner))
	}

	// Register Casper scheme if signer is available (only explicitly specified networks)
	if casperSigner != nil {
		facilitator.Register([]x402.Network{casperNetwork}, casperFacilitator.NewExactCasperScheme(casperSigner, &casperFacilitator.ExactCasperSchemeConfig{}))
	}

	// Register Canton scheme if signer is available (only explicitly specified networks)
	if cantonSigner != nil {
		facilitator.Register([]x402.Network{cantonNetwork}, cantonFacilitator.NewExactCantonScheme(cantonSigner, cantonFacilitator.Config{
			SynchronizerID: os.Getenv("CANTON_SYNCHRONIZER_ID"),
			Networks:       []x402.Network{cantonNetwork},
		}))
	}

	// Add lifecycle hooks
	facilitator.OnAfterVerify(func(ctx x402.FacilitatorVerifyResultContext) error {
		fmt.Printf("✅ Payment verified\n")
		return nil
	})

	facilitator.OnAfterSettle(func(ctx x402.FacilitatorSettleResultContext) error {
		fmt.Printf("🎉 Payment settled: %s\n", ctx.Result.Transaction)
		return nil
	})

	// Setup Gin router
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(gin.Recovery())

	// Supported endpoint
	r.GET("/supported", func(c *gin.Context) {
		supported := facilitator.GetSupported()
		c.JSON(http.StatusOK, supported)
	})

	// Health endpoint
	r.GET("/health", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})

	// Verify endpoint
	r.POST("/verify", func(c *gin.Context) {
		ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Second)
		defer cancel()

		var reqBody struct {
			PaymentPayload      json.RawMessage `json:"paymentPayload"`
			PaymentRequirements json.RawMessage `json:"paymentRequirements"`
		}

		if err := c.BindJSON(&reqBody); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request body"})
			return
		}

		result, err := facilitator.Verify(ctx, reqBody.PaymentPayload, reqBody.PaymentRequirements)
		if err != nil {
			var verifyErr *x402.VerifyError
			if errors.As(err, &verifyErr) {
				c.JSON(http.StatusOK, x402.VerifyResponse{
					IsValid:        false,
					InvalidReason:  verifyErr.InvalidReason,
					InvalidMessage: verifyErr.InvalidMessage,
					Payer:          verifyErr.Payer,
				})
				return
			}
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}

		c.JSON(http.StatusOK, result)
	})

	// Settle endpoint
	r.POST("/settle", func(c *gin.Context) {
		ctx, cancel := context.WithTimeout(c.Request.Context(), 60*time.Second)
		defer cancel()

		var reqBody struct {
			PaymentPayload      json.RawMessage `json:"paymentPayload"`
			PaymentRequirements json.RawMessage `json:"paymentRequirements"`
		}

		if err := c.BindJSON(&reqBody); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request body"})
			return
		}

		result, err := facilitator.Settle(ctx, reqBody.PaymentPayload, reqBody.PaymentRequirements)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}

		c.JSON(http.StatusOK, result)
	})

	// Print startup info
	fmt.Printf("🚀 All Networks Facilitator listening on http://localhost:%s\n", defaultPort)
	if evmSigner != nil {
		fmt.Printf("   EVM: %s on %s\n", evmSigner.GetAddresses()[0], evmNetwork)
	}
	if svmSigner != nil {
		fmt.Printf("   SVM: %s on %s\n", svmSigner.GetAddresses(context.Background(), string(svmNetwork))[0], svmNetwork)
	}
	if casperSigner != nil {
		fmt.Printf("   Casper: %s on %s\n", casperSigner.GetAddresses(context.Background(), string(casperNetwork))[0], casperNetwork)
	}
	if cantonSigner != nil {
		fmt.Printf("   Canton: %s on %s\n", cantonSigner.GetAddresses()[0], cantonNetwork)
	}
	fmt.Println()

	return r.Run(":" + defaultPort)
}
