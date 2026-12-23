
require("dotenv").config();

const BASE = process.env.HOTEL_API_URL;
const headers = {
  Authorization: `Bearer ${process.env.HOTEL_API_KEY}`,
  "Content-Type": "application/json"
};

async function post(path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });

  console.log(path, "Status:", response.status);
  console.log(await response.text());
}

async function main() {
  // Reply to the electrical safety complaint
  await post("/reply", {
    message_id: "M101",
    text: "Thank you for telling us. Please stop using that socket and move away from it. We are escalating this immediately and sending maintenance to inspect it. If you notice smoke or fire, move to safety and alert hotel staff immediately.",
    topics: ["safety", "room_problem"],
    escalate: true
  });

  // Send the repair person to room 203
  await post("/repair", {
    room: 203
  });
}

main().catch(console.error);
