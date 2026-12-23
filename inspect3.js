
require("dotenv").config();

const BASE = process.env.HOTEL_API_URL;
const headers = {
  Authorization: `Bearer ${process.env.HOTEL_API_KEY}`
};

async function get(path) {
  const response = await fetch(`${BASE}${path}`, { headers });
  const text = await response.text();

  console.log(`\n===== ${path} | HTTP ${response.status} =====`);

  try {
    console.log(JSON.stringify(JSON.parse(text), null, 2));
  } catch {
    console.log(text);
  }
}

async function main() {
  await get("/status");
  await get("/bookings");
  await get("/events?after=0");
}

main().catch(console.error);
