import { VerifyResponse, PaymentPayloadV2, PaymentRequirementsV2 } from "@x402/core/types";
import { getFacilitator } from "../index";

/**
 * Handles POST requests to verify x402 payments
 *
 * @param req - The incoming request containing payment verification details
 * @returns A JSON response indicating whether the payment is valid
 */
export async function POST(req: Request) {
  // Parse request body - handle JSON parsing errors separately
  let paymentPayload: PaymentPayloadV2 | undefined;
  let paymentRequirements: PaymentRequirementsV2 | undefined;

  try {
    const body = await req.json();
    paymentPayload = body.paymentPayload as PaymentPayloadV2;
    paymentRequirements = body.paymentRequirements as PaymentRequirementsV2;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error("Failed to parse request body:", errorMessage);
    return Response.json(
      {
        isValid: false,
        invalidReason: "invalid_json",
        invalidMessage: "Failed to parse request body",
        error: "Failed to parse request body",
      } as VerifyResponse,
      { status: 400 },
    );
  }

  // Check for missing parameters
  if (!paymentPayload || !paymentRequirements) {
    return Response.json(
      {
        isValid: false,
        invalidReason: "missing_parameters",
        invalidMessage: "Missing paymentPayload or paymentRequirements",
        error: "Missing paymentPayload or paymentRequirements",
      } as VerifyResponse,
      { status: 400 },
    );
  }

  try {
    const facilitator = await getFacilitator();

    // Hooks will automatically:
    // - Track verified payment (onAfterVerify)
    // - Extract and catalog discovery info (onAfterVerify)
    const response: VerifyResponse = await facilitator.verify(paymentPayload, paymentRequirements);

    return Response.json(response);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error("Verify error:", errorMessage);
    return Response.json(
      {
        isValid: false,
        invalidReason: "unexpected_error",
        invalidMessage: errorMessage,
        error: errorMessage,
      } as VerifyResponse,
      { status: 500 },
    );
  }
}

/**
 * Provides API documentation for the verify endpoint
 *
 * @returns A JSON response describing the verify endpoint and its expected request body
 */
export async function GET() {
  return Response.json({
    endpoint: "/verify",
    description: "POST to verify x402 payments",
    body: {
      paymentPayload: "PaymentPayloadV2",
      paymentRequirements: "PaymentRequirementsV2",
    },
  });
}
