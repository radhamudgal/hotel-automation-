
require("dotenv").config();

const BASE = process.env.HOTEL_API_URL;

async function check(endpoint) {
  const response = await fetch(`${BASE}${endpoint}`, {
    headers: {
      Authorization: `Bearer ${process.env.HOTEL_API_KEY}`
    }
  });

  console.log("\nEndpoint:", endpoint);
  console.log("Status:", response.status);
  console.log("Response:", await response.text());
}

async function main() {
  await check("/bookings");
  await check("/bookings?cursor=2");
  await check("/bookings?after=2");
  await check("/bookings?offset=2");
}

main();
