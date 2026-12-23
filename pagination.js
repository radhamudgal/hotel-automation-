
require("dotenv").config();

const BASE = process.env.HOTEL_API_URL;

const headers = {
  Authorization: `Bearer ${process.env.HOTEL_API_KEY}`
};

async function getBookings(page) {
  const url = `${BASE}/bookings?page=${page}`;

  const response = await fetch(url, { headers });
  const text = await response.text();

  if (!response.ok) {
    throw new Error(
      `Page ${page} failed: HTTP ${response.status} - ${text}`
    );
  }

  return JSON.parse(text);
}

async function main() {
  console.log("Fetching all hotel bookings...\n");

  // First page tells us how many pages exist
  const firstPage = await getBookings(1);

  const allBookings = [...firstPage.bookings];

  console.log(`Page 1/${firstPage.pages}: ${firstPage.bookings.length} bookings`);

  // Fetch remaining pages
  for (let page = 2; page <= firstPage.pages; page++) {
    await new Promise(resolve => setTimeout(resolve, 350));

    const result = await getBookings(page);

    allBookings.push(...result.bookings);

    console.log(
      `Page ${page}/${firstPage.pages}: ${result.bookings.length} bookings`
    );
  }

  console.log("\n========== ALL BOOKINGS ==========");
  console.log("Total bookings:", allBookings.length);

  console.log("\n");

  for (const booking of allBookings) {
    console.log("--------------------------------");
    console.log("Booking ID:", booking.booking_id);
    console.log("Guest:", booking.guest);
    console.log("Room Type:", booking.room_type);
    console.log("Status:", booking.status);
    console.log("Room:", booking.room);
    console.log("Step Free:", booking.step_free);
    console.log("Children:", booking.children);
    console.log("Comment:", booking.comment);
    console.log("Arrival:", booking.arrival_time || "N/A");
    console.log("Checkout:", booking.checkout_due || "N/A");
  }

  console.log("\n========== EXPECTED GUESTS ==========");

  const expected = allBookings.filter(
    booking => booking.status === "expected"
  );

  console.log(JSON.stringify(expected, null, 2));

  console.log("\n========== SUMMARY ==========");
  console.log("Total:", allBookings.length);
  console.log(
    "In house:",
    allBookings.filter(b => b.status === "in_house").length
  );
  console.log(
    "Expected:",
    expected.length
  );
  console.log(
    "Checked out:",
    allBookings.filter(b => b.status === "checked_out").length
  );
}

main().catch(error => {
  console.error("\nERROR:", error.message);
});
