const fs = require("fs");

const { ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN, ZOHO_ZSOID } = process.env;
const pageSize = 50;
const maxWebinarRequests = 100;

async function requestJson(url, options, label) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw new Error(`${label} could not reach Zoho; existing sessions.json was kept.`);
  }
  return readJson(response, label);
}

async function readJson(res, label) {
  if (!res.ok) {
    throw new Error(`${label} failed (HTTP ${res.status}). Check your Zoho credentials and ZohoWebinar.webinar.READ access.`);
  }
  let text;
  try {
    text = await res.text();
  } catch {
    throw new Error(`${label} response could not be read; existing sessions.json was kept.`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON.`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${label} returned an unexpected response.`);
  }
  if (data.error) {
    throw new Error(`${label} was rejected by Zoho. Check your credentials and API permissions.`);
  }
  return data;
}

function positiveNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function normalizeHostId(value) {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  return null;
}

function timezoneName(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const name = value.trim();
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return name;
  } catch {
    return null;
  }
}

async function getAccessToken() {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: ZOHO_REFRESH_TOKEN,
    client_id: ZOHO_CLIENT_ID,
    client_secret: ZOHO_CLIENT_SECRET,
  });
  const data = await requestJson("https://accounts.zohocloud.ca/oauth/v2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  }, "Token request");
  if (typeof data.access_token !== "string" || !data.access_token.trim()) {
    throw new Error("Token request did not return an access token.");
  }
  return data.access_token;
}

function publicSession(session) {
  if (!session || typeof session !== "object" || Array.isArray(session)) {
    throw new Error("Webinar request returned an invalid session; existing sessions.json was kept.");
  }
  // Publish only the existing public fields. Never include organizer start links.
  return {
    topic: session.topic,
    hostId: normalizeHostId(session.presenterZuid),
    hostEmail: typeof session.presenterEmail === "string" ? session.presenterEmail.trim().toLowerCase() || null : null,
    startTime: session.startTime,
    startTimeMillis: positiveNumber(session.startTimeMillis),
    timezone: timezoneName(session.timezone),
    duration: positiveNumber(session.duration),
    registrationLink: session.registrationLink,
  };
}

function sessionIdentity(session, published) {
  const key = normalizeHostId(session.webinarKey) || normalizeHostId(session.meetingKey) || normalizeHostId(session.sysId);
  const occurrence = normalizeHostId(session.instanceId) || normalizeHostId(session.sysId);
  // Recurring webinars can share a key, so retain each occurrence and start time.
  return JSON.stringify([
    key || published.registrationLink || published.topic,
    occurrence,
    published.startTimeMillis || published.startTime || null,
    published.hostId || published.hostEmail,
  ]);
}

async function getUpcomingWebinars(token) {
  const sessions = new Map();
  const fullPages = new Set();
  for (let index = 1; index <= maxWebinarRequests; index += 1) {
    const url = new URL(`https://webinar.zohocloud.ca/api/v2/${ZOHO_ZSOID}/webinar.json`);
    url.searchParams.set("listtype", "upcoming");
    url.searchParams.set("filterType", "allWebinars");
    url.searchParams.set("index", String(index));
    url.searchParams.set("count", String(pageSize));
    const data = await requestJson(url.href, { headers: { Authorization: `Zoho-oauthtoken ${token}` } }, "Webinar request");
    if (!Array.isArray(data.session)) {
      throw new Error("Webinar request did not return a session array; existing sessions.json was kept.");
    }
    const pageKeys = [];
    for (const session of data.session) {
      const published = publicSession(session);
      const identity = sessionIdentity(session, published);
      pageKeys.push(identity);
      sessions.set(identity, published);
    }
    // An overlapping final page may legitimately contain only already-seen rows.
    if (data.session.length < pageSize) return Array.from(sessions.values());
    const fingerprint = JSON.stringify(pageKeys.sort());
    if (fullPages.has(fingerprint)) {
      throw new Error("Zoho repeated a full webinar page; existing sessions.json was kept. Check pagination support.");
    }
    fullPages.add(fingerprint);
    // Zoho documents a record index without defining page/offset increments.
    // Advance by one and deduplicate to avoid skipping rows under either scheme.
  }
  throw new Error(`Webinar refresh exceeded ${maxWebinarRequests} list requests; existing sessions.json was kept. Pagination is incomplete.`);
}

async function main() {
  const missing = Object.entries({
    ZOHO_CLIENT_ID,
    ZOHO_CLIENT_SECRET,
    ZOHO_REFRESH_TOKEN,
    ZOHO_ZSOID,
  }).filter(([, value]) => !value || !value.trim()).map(([name]) => name);
  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const token = await getAccessToken();
  const sessions = await getUpcomingWebinars(token);
  fs.writeFileSync(
    "sessions.json",
    JSON.stringify({ updated: new Date().toISOString(), sessions }, null, 2)
  );
  console.log(`Saved ${sessions.length} sessions`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
