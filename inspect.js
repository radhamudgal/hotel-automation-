
require("dotenv").config();

const BASE = process.env.HOTEL_API_URL;
const headers = {
  Authorization: `Bearer ${process.env.HOTEL_API_KEY}`
};

async function getData(endpoint) {
  const response = await fetch(`${BASE}${endpoint}`, { headers });

  if (!response.ok) {
    throw new Error(`${endpoint}: HTTP ${response.status}`);
  }

  return response.json();
}

async function inspectHotel() {
  try {
    const [bookings, events, status] = await Promise.all([
      getData("/bookings"),
      getData("/events?after=0"),
      getData("/status")
    ]);

    console.log("\n========== BOOKINGS ==========");
    console.log(JSON.stringify(bookings, null, 2));

    console.log("\n========== EVENTS ==========");
    console.log(JSON.stringify(events, null, 2));

    console.log("\n========== STATUS ==========");
    console.log(JSON.stringify(status, null, 2));

  } catch (error) {
    console.error("Inspection failed:", error.message);
  }
}

inspectHotel();
