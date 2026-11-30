package main

import (
	"net/http"
	"testing"
)

func TestVerifyEndpoint(t *testing.T) {
	// Test revoked counterparty
	resp, err := http.Get("http://localhost:8080/verify?address=0x1234567890")
	if err != nil {
		t.Fatalf("Error making request: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Expected status code 200, got %d", resp.StatusCode)
	}

	// Test non-revoked counterparty
	resp, err = http.Get("http://localhost:8080/verify?address=0x0987654321")
	if err != nil {
		t.Fatalf("Error making request: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Expected status code 200, got %d", resp.StatusCode)
	}
}