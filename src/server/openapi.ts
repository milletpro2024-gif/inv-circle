/** OpenAPI 3.1 description of the /api/v1 surface. Amounts and rates are decimal strings. */
const money = { type: "string", pattern: "^-?\\d+(\\.\\d+)?$", description: "Decimal string (never a float)" };
const date = { type: "string", format: "date", description: "Business date YYYY-MM-DD" };
const err = { $ref: "#/components/responses/Error" };
const secured = [{ session: [] }, { bearer: [] }];
const op = (summary: string, extra: Record<string, unknown> = {}) => ({ summary, security: secured, responses: { 200: { description: "OK" }, 401: err, 403: err, 404: err, 409: err, 422: err, 429: err }, ...extra });
const jsonBody = (schema: unknown) => ({ requestBody: { required: true, content: { "application/json": { schema } } } });

export const OPENAPI = {
  openapi: "3.1.0",
  info: { title: "Investors Circle API", version: "1.0.0", description: "Versioned API. Every endpoint enforces role, entity, investor-membership and active coordinator-assignment scope server-side. Errors: { error: { code, message, details }, requestId }." },
  servers: [{ url: "/api/v1" }],
  components: {
    securitySchemes: { session: { type: "apiKey", in: "cookie", name: "ic_session" }, bearer: { type: "http", scheme: "bearer", description: "Session token; cookie-authenticated writes also require a same-origin Origin header." } },
    responses: { Error: { description: "Error", content: { "application/json": { schema: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string", enum: ["unauthenticated", "mfa_required", "forbidden", "not_found", "validation_failed", "conflict", "rate_limited", "invalid_state", "internal"] }, message: { type: "string" }, details: {} } }, requestId: { type: "string" } } } } } } },
    schemas: {
      AgreementTerms: {
        type: "object",
        required: ["currency", "principal", "startDate", "maturityDate", "interest", "repayment"],
        properties: {
          currency: { type: "string", example: "INR" },
          principal: money,
          startDate: date,
          maturityDate: date,
          interest: { type: "object", properties: { basis: { enum: ["simple", "flat", "reducing_balance", "compound"] }, dayCount: { enum: ["ACT_365F", "ACT_360", "ACT_ACT_ISDA", "30_360_US", "30E_360", "30E_360_ISDA"] }, regime: { type: "object", description: "fixed | floating | step | tiered | zero | custom" }, compounding: { enum: ["none", "daily", "monthly", "quarterly", "half_yearly", "annual"] }, accrual: { enum: ["daily", "periodic"] }, interestPayment: { enum: ["periodic", "deferred", "capitalise"] }, upfrontDiscount: money, overdue: { type: "object" } } },
          repayment: { type: "object", properties: { pattern: { enum: ["emi", "equal_principal", "interest_only", "bullet", "balloon", "custom", "lump_sum", "on_demand", "flexible", "revolving"] }, frequency: { enum: ["weekly", "monthly", "quarterly", "half_yearly", "annual"] }, moratorium: { type: "object" }, businessDay: { enum: ["none", "following", "modified_following", "preceding"] }, endOfMonth: { type: "boolean" }, allocationOrder: { type: "array", items: { enum: ["fees", "penalty", "interest", "principal"] } } } },
        },
      },
      Payment: { type: "object", required: ["agreementId", "paymentDate", "cashAmount", "method", "utr"], properties: { agreementId: { type: "string", format: "uuid" }, paymentDate: date, cashAmount: money, tdsAmount: money, method: { enum: ["neft", "rtgs", "imps", "upi", "cheque", "other"] }, utr: { type: "string" }, excessTreatment: { enum: ["advance", "prepay_principal", "refund"] }, notes: { type: "string" } } },
    },
  },
  paths: {
    "/investors": { get: op("List investors in scope"), post: op("Create (admin) or draft (coordinator) an investor") },
    "/investors/{id}": { get: op("Investor detail (internal notes excluded for investor users)") },
    "/assignments": { post: op("Assign or reassign a coordinator (effective-dated)") },
    "/agreements": { get: op("List agreements in scope"), post: op("Create an agreement and submit it for approval", jsonBody({ type: "object", properties: { investorId: { type: "string" }, entityId: { type: "string" }, purpose: { type: "string" }, terms: { $ref: "#/components/schemas/AgreementTerms" } } })) },
    "/agreements/{id}": { get: op("Agreement with versions, balances, rates and schedule") },
    "/agreements/{id}/schedule": { get: op("Current projected schedule with paid amounts") },
    "/agreements/{id}/statement": { get: op("Reconciled statement (JSON)") },
    "/projections": { post: op("Non-posting projection for arbitrary terms", jsonBody({ type: "object", properties: { terms: { $ref: "#/components/schemas/AgreementTerms" } } })) },
    "/payments": { get: op("List payments in scope"), post: op("Record a payment (maker step)", jsonBody({ $ref: "#/components/schemas/Payment" })) },
    "/approvals": { get: op("List approval requests") },
    "/approvals/{id}/decision": { post: op("Approve or reject (checker); posting is atomic on final approval", jsonBody({ type: "object", properties: { decision: { enum: ["approve", "reject"] }, comment: { type: "string" } } })) },
    "/documents/uploads": { post: op("Authorise a direct upload; returns a short-lived signed URL") },
    "/documents/uploads/{versionId}/complete": { post: op("Verify size, type, checksum and malware scan; activate version") },
    "/documents/{id}/download": { get: op("Logged redirect to a 5-minute signed download URL") },
    "/statements/export": { get: op("Statement export (csv | xlsx | pdf)") },
    "/reports/{key}/export": { get: op("Report export (csv | xlsx | pdf)") },
  },
};
