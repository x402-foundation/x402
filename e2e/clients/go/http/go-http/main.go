package main

import (
	"context"
	"fmt"
	"net/http"

	e2eclient "github.com/x402-foundation/x402/e2e/clients/go"
	"github.com/x402-foundation/x402/registry"
)

func main() {
	// Start HTTP server with new endpoint
	http.HandleFunc("/verify", func(w http.ResponseWriter, r *http.Request) {
		counterparty := r.URL.Query().Get("address")
		if counterparty == "" {
			http.Error(w, "Missing address parameter", http.StatusBadRequest)
			return
		}

		verdict, err := registry.CheckRevocation(counterparty)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}

		fmt.Fprintf(w, "Verdict: %s", verdict)
	})

	// Start HTTP server on a separate goroutine
	go func() {
		if err := http.ListenAndServe(":8080", nil); err != nil {
			fmt.Printf("HTTP server failed: %v\n", err)
		}
	}()

	// Continue with e2e client scenario
	client := e2eclient.CreateClient()
	if client == nil {
		return
	}
	e2eclient.RunScenario(context.Background(), client)
}
