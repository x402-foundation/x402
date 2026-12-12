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
	"github.com/joho/godotenv"
	x402 "github.com/x402-foundation/x402/go/v2"
	evm "github.com/x402-foundation/x402/go/v2/mechanisms/evm/exact/facilitator"
	evmv1 "github.com/x402-foundation/x402/go/v2/mechanisms/evm/exact/v1/facilitator"
	uptoevm "github.com/x402-foundation/x402/go/v2/mechanisms/evm/upto/facilitator"
	svmmech "github.com/x402-foundation/x402/go/v2/mechanisms/svm"
	svm "github.com/x402-foundation/x402/go/v2/mechanisms/svm/exact/facilitator"
	svmv1 "github.com/x402-foundation/x402/go/v2/mechanisms/svm/exact/v1/facilitator"
)

const (
	DefaultPort = "4022"
)

func main() {
	godotenv.Load()

	evmPrivateKey := os.Getenv("EVM_PRIVATE_KEY")
	if evmPrivateKey == "" {
		fmt.Println("❌ EVM_PRIVATE_KEY environment variable is required")
		os.Exit(1)
	}

	svmPrivateKey := os.Getenv("SVM_PRIVATE_KEY")

	evmNetwork := x402.Network("eip155:84532")
	svmNetwork := x402.Network("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1")

	evmSigner, err := newFacilitatorEvmSigner(evmPrivateKey, DefaultEvmRPC)
	if err != nil {
		fmt.Printf("❌ Failed to create EVM signer: %v\n", err)
		os.Exit(1)
	}

	var svmSigner *facilitatorSvmSigner
	if svmPrivateKey != "" {
		svmSigner, _ = newFacilitatorSvmSigner(svmPrivateKey, DefaultSvmRPC)
	}

	facilitator := x402.Newx402Facilitator()

	// Register V2 EVM scheme with smart wallet deployment support
	evmConfig := &evm.ExactEvmSchemeConfig{
		// Add trusted ERC-6492 factory addresses here (e.g. your chosen ERC-4337 smart wallet factory).
		// A non-empty slice enables smart wallet deployment; an empty slice denies all factory calls.
		EIP6492AllowedFactories: []string{},
	}
	facilitator.Register([]x402.Network{evmNetwork}, evm.NewExactEvmScheme(evmSigner, evmConfig))
	facilitator.Register([]x402.Network{evmNetwork}, uptoevm.NewUptoEvmScheme(evmSigner, nil))

	// Register V1 EVM scheme with smart wallet deployment support
	evmV1Config := &evmv1.ExactEvmSchemeV1Config{
		// Add trusted ERC-6492 factory addresses here (e.g. your chosen ERC-4337 smart wallet factory).
		// A non-empty slice enables smart wallet deployment; an empty slice denies all factory calls.
		EIP6492AllowedFactories: []string{},
	}
	facilitator.RegisterV1([]x402.Network{"base-sepolia"}, evmv1.NewExactEvmSchemeV1(evmSigner, evmV1Config))

	if svmSigner != nil {
		settlementCache := svmmech.NewSettlementCache()
		facilitator.Register([]x402.Network{svmNetwork}, svm.NewExactSvmScheme(svmSigner, &svm.Config{SettlementCache: settlementCache}))
		facilitator.RegisterV1([]x402.Network{"solana-devnet"}, svmv1.NewExactSvmSchemeV1(svmSigner, settlementCache))
	}

	facilitator.OnAfterVerify(func(ctx x402.FacilitatorVerifyResultContext) error {
		fmt.Printf("✅ Payment verified\n")
		return nil
	})

	facilitator.OnAfterSettle(func(ctx x402.FacilitatorSettleResultContext) error {
		fmt.Printf("🎉 Payment settled: %s\n", ctx.Result.Transaction)
		return nil
	})

	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(gin.Recovery())

	// Supported endpoint - returns supported networks and schemes
	r.GET("/supported", func(c *gin.Context) {
		// Get supported kinds - networks already registered
		supported := facilitator.GetSupported()
		c.JSON(http.StatusOK, supported)
	})

	// Verify endpoint - verifies payment signatures
	r.POST("/verify", func(c *gin.Context) {
		endpointT0 := time.Now()
		defer func() {
			fmt.Printf("/verify completed in %.3fs\n", time.Since(endpointT0).Seconds())
		}()

		ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Second)
		defer cancel()

		// Read request body
		var reqBody struct {
			PaymentPayload      json.RawMessage `json:"paymentPayload"`
			PaymentRequirements json.RawMessage `json:"paymentRequirements"`
		}

		if err := c.BindJSON(&reqBody); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request body"})
			return
		}

		// Verify payment
		result, err := facilitator.Verify(ctx, reqBody.PaymentPayload, reqBody.PaymentRequirements)
		if err != nil {
			// Invalid payments come back as *x402.VerifyError and are answered with
			// 200 {"isValid": false, ...}; any other error is a facilitator failure (500).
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

		// Success! result.IsValid is guaranteed to be true
		c.JSON(http.StatusOK, result)
	})

	// Settle endpoint - settles payments on-chain
	r.POST("/settle", func(c *gin.Context) {
		endpointT0 := time.Now()
		defer func() {
			fmt.Printf("/settle completed in %.3fs\n", time.Since(endpointT0).Seconds())
		}()

		ctx, cancel := context.WithTimeout(c.Request.Context(), 60*time.Second)
		defer cancel()

		// Read request body
		var reqBody struct {
			PaymentPayload      json.RawMessage `json:"paymentPayload"`
			PaymentRequirements json.RawMessage `json:"paymentRequirements"`
		}

		if err := c.BindJSON(&reqBody); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request body"})
			return
		}

		// Settle payment
		result, err := facilitator.Settle(ctx, reqBody.PaymentPayload, reqBody.PaymentRequirements)
		if err != nil {
			var settleErr *x402.SettleError
			if errors.As(err, &settleErr) {
				c.JSON(http.StatusOK, x402.SettleResponse{
					Success:      false,
					ErrorReason:  settleErr.ErrorReason,
					ErrorMessage: settleErr.ErrorMessage,
					Payer:        settleErr.Payer,
					Transaction:  settleErr.Transaction,
					Network:      settleErr.Network,
				})
				return
			}
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}

		// Success! result.Success is guaranteed to be true
		c.JSON(http.StatusOK, result)
	})

	fmt.Printf("🚀 Facilitator listening on http://localhost:%s\n", DefaultPort)
	fmt.Printf("   EVM: %s on %s\n", evmSigner.GetAddresses()[0], evmNetwork)
	if svmSigner != nil {
		fmt.Printf("   SVM: %s on %s\n", svmSigner.GetAddresses(context.Background(), string(svmNetwork))[0], svmNetwork)
	}
	fmt.Println()

	if err := r.Run(":" + DefaultPort); err != nil {
		fmt.Printf("Error starting server: %v\n", err)
		os.Exit(1)
	}
}
