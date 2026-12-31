package main

import (
	"fmt"
	"net/http"
	"os"
	"time"

	ginfw "github.com/gin-gonic/gin"
	"github.com/joho/godotenv"
	x402 "github.com/x402-foundation/x402/go/v2"
	x402http "github.com/x402-foundation/x402/go/v2/http"
	ginmw "github.com/x402-foundation/x402/go/v2/http/gin"
	canton "github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/server"
	casper "github.com/x402-foundation/x402/go/v2/mechanisms/casper/exact/server"
	evm "github.com/x402-foundation/x402/go/v2/mechanisms/evm/exact/server"
	svm "github.com/x402-foundation/x402/go/v2/mechanisms/svm/exact/server"
)

/**
 * All Networks Server Example
 *
 * Demonstrates how to create a server that supports all available networks with
 * optional chain configuration via environment variables.
 *
 * New chain support should be added here in alphabetic order by network prefix
 * (e.g., "eip155" before "solana").
 */

const (
	defaultPort = "4021"
)

func main() {
	godotenv.Load()

	// Configuration - optional per network
	evmAddress := os.Getenv("EVM_PAYEE_ADDRESS")
	svmAddress := os.Getenv("SVM_PAYEE_ADDRESS")
	casperAddress := os.Getenv("CASPER_PAYEE_ADDRESS")
	cantonAddress := os.Getenv("CANTON_ADDRESS")
	cantonInstrumentAdmin := os.Getenv("CANTON_INSTRUMENT_ADMIN")

	// Validate at least one address is provided
	if evmAddress == "" && svmAddress == "" && casperAddress == "" && cantonAddress == "" {
		fmt.Println("❌ At least one of EVM_PAYEE_ADDRESS, SVM_PAYEE_ADDRESS, CASPER_PAYEE_ADDRESS, or CANTON_ADDRESS is required")
		os.Exit(1)
	}

	facilitatorURL := os.Getenv("FACILITATOR_URL")
	if facilitatorURL == "" {
		fmt.Println("❌ FACILITATOR_URL environment variable is required")
		fmt.Println("   Example: https://x402.org/facilitator")
		os.Exit(1)
	}

	// Network configuration
	evmNetwork := x402.Network("eip155:84532")                            // Base Sepolia
	svmNetwork := x402.Network("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1") // Solana Devnet
	casperNetwork := x402.Network("casper:casper-test")                   // Casper Testnet
	cantonNetwork := x402.Network("canton:mainnet")                       // override with CANTON_NETWORK
	if v := os.Getenv("CANTON_NETWORK"); v != "" {
		cantonNetwork = x402.Network(v)
	}
	fmt.Printf("🚀 Starting All Networks Server...\n")
	if evmAddress != "" {
		fmt.Printf("   EVM Payee address: %s\n", evmAddress)
		fmt.Printf("   EVM Network: %s\n", evmNetwork)
	}
	if svmAddress != "" {
		fmt.Printf("   SVM Payee address: %s\n", svmAddress)
		fmt.Printf("   SVM Network: %s\n", svmNetwork)
	}
	if casperAddress != "" {
		fmt.Printf("   Casper Payee address: %s\n", casperAddress)
		fmt.Printf("   Casper Network: %s\n", casperNetwork)
	}
	if cantonAddress != "" {
		fmt.Printf("   Canton Payee party: %s\n", cantonAddress)
		fmt.Printf("   Canton Network: %s\n", cantonNetwork)
	}
	fmt.Printf("   Facilitator: %s\n", facilitatorURL)

	// Create Gin router
	r := ginfw.Default()

	// Create HTTP facilitator client
	facilitatorClient := x402http.NewHTTPFacilitatorClient(&x402http.FacilitatorConfig{
		URL: facilitatorURL,
	})

	// Build accepts array dynamically based on configured addresses
	paymentOptions := x402http.PaymentOptions{}
	if evmAddress != "" {
		paymentOptions = append(paymentOptions, x402http.PaymentOption{
			Scheme:  "exact",
			Price:   "$0.001",
			Network: evmNetwork,
			PayTo:   evmAddress,
		})
	}
	if svmAddress != "" {
		paymentOptions = append(paymentOptions, x402http.PaymentOption{
			Scheme:  "exact",
			Price:   "$0.001",
			Network: svmNetwork,
			PayTo:   svmAddress,
		})
	}
	if casperAddress != "" {
		paymentOptions = append(paymentOptions, x402http.PaymentOption{
			Scheme:  "exact",
			Price:   "$0.001",
			Network: casperNetwork,
			PayTo:   casperAddress,
		})
	}
	if cantonAddress != "" {
		// Canton prices are explicit asset amounts: Canton Coin has no dollar
		// peg. instrumentId names the registrar (the DSO for Canton Coin).
		paymentOptions = append(paymentOptions, x402http.PaymentOption{
			Scheme: "exact",
			Price: x402.AssetAmount{
				Amount: "100000000", // 0.01 CC (1 CC = 1e10 atomic units)
				Asset:  "CC",
				Extra: map[string]interface{}{
					"instrumentId": map[string]interface{}{
						"admin": cantonInstrumentAdmin,
						"id":    "Amulet",
					},
				},
			},
			Network: cantonNetwork,
			PayTo:   cantonAddress,
		})
	}

	// Configure routes
	routes := x402http.RoutesConfig{
		"GET /weather": {
			Accepts:     paymentOptions,
			Description: "Get weather data for a city",
			MimeType:    "application/json",
		},
	}

	// Build scheme config dynamically based on configured addresses
	schemes := []ginmw.SchemeConfig{}
	if evmAddress != "" {
		schemes = append(schemes, ginmw.SchemeConfig{
			Network: evmNetwork,
			Server:  evm.NewExactEvmScheme(),
		})
	}
	if svmAddress != "" {
		schemes = append(schemes, ginmw.SchemeConfig{
			Network: svmNetwork,
			Server:  svm.NewExactSvmScheme(),
		})
	}
	if casperAddress != "" {
		schemes = append(schemes, ginmw.SchemeConfig{
			Network: casperNetwork,
			Server:  casper.NewExactCasperScheme(),
		})
	}
	if cantonAddress != "" {
		schemes = append(schemes, ginmw.SchemeConfig{
			Network: cantonNetwork,
			Server:  canton.NewExactCantonScheme(),
		})
	}

	// Apply x402 payment middleware
	r.Use(ginmw.X402Payment(ginmw.Config{
		Routes:      routes,
		Facilitator: facilitatorClient,
		Schemes:     schemes,
		Timeout:     30 * time.Second,
	}))

	// Protected endpoint - requires payment
	r.GET("/weather", func(c *ginfw.Context) {
		city := c.DefaultQuery("city", "San Francisco")

		weatherData := map[string]map[string]interface{}{
			"San Francisco": {"weather": "foggy", "temperature": 60},
			"New York":      {"weather": "cloudy", "temperature": 55},
			"London":        {"weather": "rainy", "temperature": 50},
			"Tokyo":         {"weather": "clear", "temperature": 65},
		}

		data, exists := weatherData[city]
		if !exists {
			data = map[string]interface{}{"weather": "sunny", "temperature": 70}
		}

		c.JSON(http.StatusOK, ginfw.H{
			"city":        city,
			"weather":     data["weather"],
			"temperature": data["temperature"],
			"timestamp":   time.Now().Format(time.RFC3339),
		})
	})

	// Health check endpoint - no payment required
	r.GET("/health", func(c *ginfw.Context) {
		c.JSON(http.StatusOK, ginfw.H{
			"status":  "ok",
			"version": "2.0.0",
		})
	})

	fmt.Printf("   Server listening on http://localhost:%s\n\n", defaultPort)

	if err := r.Run(":" + defaultPort); err != nil {
		fmt.Printf("Error starting server: %v\n", err)
		os.Exit(1)
	}
}
