// Transport checks and body decoding for the agent browser bridge.
//
// The bridge is reachable only from this machine, but loopback is shared with
// every other local process and with any web page the user visits. A web page
// cannot set the `Host` header of a fetch it makes, and cannot drop `Origin`
// from a POST, so requiring the exact loopback authority and refusing every
// request that carries an `Origin` keeps page scripts and DNS-rebinding hosts
// out regardless of the bearer token.

const MAX_BODY_BYTES = 65536;

class BridgeHttpError extends Error {
  constructor(status, code, message, nextSteps = []) {
    super(message);
    this.status = status;
    this.code = code;
    this.nextSteps = nextSteps;
  }
}

// `agent`, `command` and `args` are the three parts every request carries.
const REQUEST_KEYS = ["agent", "command", "page", "args", "expectUrl", "timeoutMs"];

function checkTransport(request, port, token) {
  if (request.headers.host !== `127.0.0.1:${port}`) {
    throw new BridgeHttpError(403, "bridge_unavailable", "Access denied");
  }
  if (request.headers.origin !== undefined) {
    throw new BridgeHttpError(403, "bridge_unavailable", "Access denied");
  }
  if (request.headers.authorization !== `Bearer ${token}`) {
    throw new BridgeHttpError(403, "bridge_unavailable", "Access denied");
  }
}

async function readJsonBody(request) {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new BridgeHttpError(413, "invalid_argument", "Request too large");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BridgeHttpError(413, "invalid_argument", "Request too large");
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BridgeHttpError(400, "invalid_argument", "Request body is not JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new BridgeHttpError(400, "invalid_argument", "Request body must be a JSON object");
  }
  return body;
}

function invalidArgument(message, nextSteps = []) {
  return new BridgeHttpError(400, "invalid_argument", message, nextSteps);
}

// Decode and validate one `/v1/command` request. Only the envelope is checked
// here; which arguments a command accepts is the command's own business.
function parseCommand(body) {
  const { agent, command, page, args, expectUrl, timeoutMs } = body;
  if (typeof agent !== "string" || !agent || agent.length > 512) {
    throw invalidArgument("Missing agent identity.", ["Pass the agent that owns the share."]);
  }
  if (typeof command !== "string" || !command) throw invalidArgument("Missing command.");
  if (page !== undefined && page !== null && (typeof page !== "string" || !page || page.length > 512)) {
    throw invalidArgument("page must be a tab id.");
  }
  if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
    throw invalidArgument("args must be a JSON object.");
  }
  if (expectUrl !== undefined && expectUrl !== null &&
      (typeof expectUrl !== "string" || !expectUrl || expectUrl.length > 2048)) {
    throw invalidArgument("expectUrl must be a non-empty URL fragment.");
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000)) {
    throw invalidArgument("timeoutMs must be an integer from 1 to 120000.");
  }
  return {
    agent,
    command,
    page: page ?? null,
    args: args ?? {},
    expectUrl: expectUrl ?? null,
    timeoutMs: timeoutMs ?? 15000,
  };
}

// Reject argument keys a command does not declare, so a typo fails loudly
// instead of being silently ignored.
function checkArgumentKeys(command, args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw invalidArgument(`${command}: unknown argument "${key}".`);
  }
}

module.exports = {
  BridgeHttpError,
  REQUEST_KEYS,
  checkArgumentKeys,
  checkTransport,
  invalidArgument,
  parseCommand,
  readJsonBody,
};
