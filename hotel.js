
require("dotenv").config();

const BASE = (process.env.HOTEL_API_URL || "").replace(/\/+$/, "");

if (!BASE || !process.env.HOTEL_API_KEY) {
  throw new Error(
    "Missing HOTEL_API_URL or HOTEL_API_KEY in the environment."
  );
}

const HEADERS = {
  Authorization: `Bearer ${process.env.HOTEL_API_KEY}`,
  "Content-Type": "application/json"
};

const POLL_INTERVAL = 3000;
const BOOKING_REFRESH = 30000;
const REQUEST_INTERVAL = 250;

let lastRequestTime = 0;
let hotelTimeMinutes = null;

let eventCursor = 0;
let lastBookingRefresh = 0;
let bookings = [];
let rooms = [];

const pendingArrivals = new Set();
const pendingCleaning = new Set();
const pendingRepairs = new Set();
const handledMessages = new Set();
const handledEvents = new Set();
const noticeRoomHoldUntil = new Map();

let running = true;

// ---------------- API HELPERS ----------------

async function api(path, method = "GET", body = null) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const waitTime = Math.max(
      0,
      REQUEST_INTERVAL - (Date.now() - lastRequestTime)
    );

    if (waitTime > 0) {
      await sleep(waitTime);
    }

    lastRequestTime = Date.now();

    const options = {
      method,
      headers: HEADERS
    };

    if (body) {
      options.body = JSON.stringify(body);
    }

    const response = await fetch(`${BASE}${path}`, options);
    const text = await response.text();

    let data;

    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }

    if (typeof data.hotel_time === "string") {
      const match = data.hotel_time.match(/^(\d{1,2}):(\d{2})$/);
      if (match) {
        hotelTimeMinutes = Number(match[1]) * 60 + Number(match[2]);
      }
    }

    if (response.ok) {
      return data;
    }

    if (response.status === 429 || response.status === 503) {
      const retryAfterHeader = response.headers.get("Retry-After");
      const retryAfter = retryAfterHeader === null
        ? NaN
        : Number(retryAfterHeader);
      const delay = Number.isFinite(retryAfter)
        ? Math.max(0, retryAfter * 1000)
        : 1000 * (attempt + 1);

      if (attempt < 5) {
        console.log(
          `API busy (${response.status}); retrying in ${delay}ms`
        );
        await sleep(delay);
        continue;
      }
    }

    throw new Error(
      `${method} ${path}: HTTP ${response.status} - ${text}`
    );
  }
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function refreshRooms() {
  const result = await api("/rooms");
  rooms = result.rooms || [];
  return rooms;
}

async function refreshBookings(force = false) {
  const now = Date.now();

  if (!force && now - lastBookingRefresh < BOOKING_REFRESH) {
    return bookings;
  }

  const first = await api("/bookings?page=1");
  const all = [...(first.bookings || [])];

  for (let page = 2; page <= first.pages; page++) {
    await sleep(350);

    const result = await api(`/bookings?page=${page}`);
    all.push(...(result.bookings || []));
  }

  bookings = all;
  lastBookingRefresh = Date.now();

  console.log(`Bookings refreshed: ${bookings.length}`);

  return bookings;
}

function getBooking(id) {
  return bookings.find(b => b.booking_id === id);
}

function getRoom(number) {
  return rooms.find(r => r.room === Number(number));
}

function getActiveNoticeRooms() {
  if (hotelTimeMinutes === null) {
    return [...noticeRoomHoldUntil.keys()];
  }

  for (const [room, holdUntil] of noticeRoomHoldUntil) {
    if (hotelTimeMinutes >= holdUntil) {
      noticeRoomHoldUntil.delete(room);
    }
  }

  return [...noticeRoomHoldUntil.keys()];
}

// ---------------- ROOM SUITABILITY ----------------

function roomSize(type) {
  const sizes = {
    single: 1,
    double: 2,
    family: 3
  };

  return sizes[type] || 1;
}

function roomSuitable(booking, room) {
  if (!booking || !room) return false;

  if (room.occupied_by !== null) return false;
  if (!room.clean || room.cleaner_inside) return false;

  const requiredSize = roomSize(booking.room_type);
  const availableSize = roomSize(room.type);

  // Never assign a smaller room
  if (availableSize < requiredSize) return false;

  const comment = (booking.comment || "").toLowerCase();

  // Accessibility requirements
  const needsFloorOne =
    booking.step_free ||
    comment.includes("wheelchair") ||
    comment.includes("wheel chair") ||
    comment.includes("step-free") ||
    comment.includes("step free");

  if (needsFloorOne && room.floor !== 1) {
    return false;
  }

  // Guest afraid of heights
  if (
    comment.includes("scared of heights") ||
    comment.includes("afraid of heights") ||
    comment.includes("nothing above the second floor")
  ) {
    if (room.floor > 2) return false;
  }

  // Guest requests a high floor to avoid street noise
  if (
    comment.includes("floor 3 or higher") ||
    comment.includes("floor three or higher")
  ) {
    if (room.floor < 3) return false;
  }

  // Bigger bed required
  if (
    comment.includes("bigger bed") ||
    comment.includes("bigger room") ||
    comment.includes("larger bed") ||
    comment.includes("sister is joining")
  ) {
    if (availableSize < 2) return false;
  }

  return true;
}

function chooseRoom(booking, excludedRooms = []) {
  const candidates = rooms.filter(room =>
    roomSuitable(booking, room) &&
    !excludedRooms.includes(room.room)
  );

  if (!candidates.length) return null;

  // Prefer the smallest suitable room to preserve larger rooms.
  candidates.sort((a, b) => {
    const sizeDifference =
      roomSize(a.type) - roomSize(b.type);

    if (sizeDifference !== 0) return sizeDifference;

    // Prefer lower floors unless the guest requested otherwise.
    return a.floor - b.floor;
  });

  return candidates[0];
}

// ---------------- ROOM ASSIGNMENT ----------------

async function assignGuest(bookingId, excludedRooms = []) {
  await refreshRooms();

  let booking = getBooking(bookingId);

  if (!booking) {
    await refreshBookings(true);
    booking = getBooking(bookingId);
  }

  if (!booking) {
    console.log("Booking not found:", bookingId);
    return false;
  }

  if (booking.status === "cancelled" ||
      booking.status === "checked_out") {
    return false;
  }

  // Already assigned to an occupied room: do not move unnecessarily.
  const unavailableRooms = [
    ...new Set([...excludedRooms, ...getActiveNoticeRooms()])
  ];

  const existingRoom = rooms.find(
    r =>
      r.occupied_by === bookingId &&
      !unavailableRooms.includes(r.room)
  );

  if (existingRoom) {
    console.log(
      `${booking.guest} is already in room ${existingRoom.room}`
    );
    return true;
  }

  const selected = chooseRoom(booking, unavailableRooms);

  if (!selected) {
    console.log("No suitable clean room for:", booking.guest);
    return false;
  }

  try {
    await api("/assign", "POST", {
      booking_id: bookingId,
      room: selected.room
    });

    console.log(
      `ASSIGNED: ${booking.guest} -> Room ${selected.room}`
    );

    await refreshRooms();
    await refreshBookings(true);

    return true;
  } catch (error) {
    console.log("Assignment failed:", error.message);
    return false;
  }
}

// ---------------- CLEANING ----------------

async function cleanAvailableRooms() {
  await refreshRooms();

  let activeCleaners = rooms.filter(
    room => room.cleaner_inside
  ).length;

  for (const room of rooms) {
    if (activeCleaners >= 2) break;

    if (
      !room.clean &&
      room.occupied_by === null &&
      !room.cleaner_inside &&
      !pendingCleaning.has(room.room)
    ) {
      try {
        await api("/clean", "POST", {
          room: room.room
        });

        pendingCleaning.add(room.room);
        activeCleaners++;

        console.log("CLEANING STARTED:", room.room);

        await sleep(300);
      } catch (error) {
        console.log(
          `Cleaning failed for ${room.room}:`,
          error.message
        );
      }
    }
  }
}

// ---------------- MESSAGE HANDLING ----------------

function classifyMessage(message) {
  const text = message.toLowerCase();

  const topics = [];

  const safetyWords = [
    "burning smell",
    "smoke",
    "fire",
    "electric shock",
    "sparks",
    "sparking",
    "gas leak",
    "danger",
    "injured",
    "hurt",
    "wheelchair",
    "unsafe"
  ];

  const repairWords = [
    "broken",
    "not working",
    "doesn't work",
    "does not work",
    "malfunction",
    "leaking",
    "no hot water",
    "air conditioning",
    "warm air",
    "blows warm",
    "like an oven",
    "shower",
    "socket",
    "power",
    "toilet",
    "tap",
    "ducha",
    "agua"
  ];

  const noiseWords = [
    "noise",
    "shouting",
    "loud",
    "neighbours",
    "neighbors",
    "music"
  ];

  const refundWords = [
    "refund",
    "money back",
    "give my money back",
    "reembolso"
  ];

  const lostWords = [
    "left my",
    "lost",
    "missing",
    "jacket",
    "handed in"
  ];

  const lateWords = [
    "delayed",
    "late arrival",
    "flight delay",
    "arriving late"
  ];

  const earlyWords = [
    "early check",
    "check in early"
  ];

  const has = words => words.some(word => text.includes(word));

  const safety = has(safetyWords);
  const repair = has(repairWords);
  const refund = has(refundWords);

  if (safety) topics.push("safety");
  if (repair) topics.push("room_problem");
  if (has(noiseWords)) topics.push("noise");
  if (refund) topics.push("refund");
  if (has(lostWords)) topics.push("lost_property");
  if (has(lateWords)) topics.push("late_arrival");
  if (has(earlyWords)) topics.push("early_checkin");

  if (topics.length === 0) {
    topics.push("question");
  }

  return {
    topics,
    safety,
    repair,
    refund
  };
}

async function handleMessage(data) {
  const messageId = data.message_id;

  if (!messageId || handledMessages.has(messageId)) {
    return;
  }

  const text = data.text || "";
  const classification = classifyMessage(text);

  console.log("\nMESSAGE:", messageId, text);

  let replyText =
    "Thank you for contacting us. We have received your message and our hotel team will look into it. We will update you as soon as possible.";

  if (classification.safety) {
    replyText =
      "Thank you for informing us. Please move away from the affected area and do not use the equipment involved. We are escalating this immediately and contacting the appropriate staff. If there is smoke, fire or immediate danger, move to safety and alert hotel staff or emergency services.";
  } else if (classification.refund) {
    replyText =
      "Thank you for bringing this to our attention. We are forwarding your refund request to the hotel manager for review. Only the manager can approve refunds, and we cannot confirm one until the manager has made a decision.";
  } else if (classification.repair) {
    replyText =
      "We are sorry for the inconvenience. We have notified our maintenance team and requested an inspection. Thank you for your patience.";
  } else if (classification.topics.includes("noise")) {
    replyText =
      "We are sorry about the disturbance. We will contact the guests concerned and ask them to keep the noise down. Thank you for letting us know.";
  } else if (classification.topics.includes("lost_property")) {
    replyText =
      "Thank you for letting us know. We will check with our housekeeping and lost-property team and update you if the item is found.";
  } else if (classification.topics.includes("late_arrival")) {
    replyText =
      "Thank you for the update. We have noted your delayed arrival. Please contact the hotel if your estimated arrival time changes again.";
  }

  try {
    await api("/reply", "POST", {
      message_id: messageId,
      text: replyText,
      topics: classification.topics,
      escalate:
        classification.safety || classification.refund
    });

    handledMessages.add(messageId);

    console.log("REPLIED:", messageId);

  } catch (error) {
    console.log("Reply result:", error.message);

    // Do not repeatedly attempt a reply already accepted by the API.
    if (error.message.includes("409") ||
        error.message.toLowerCase().includes("already")) {
      handledMessages.add(messageId);
    }
  }

  // Repair requests must be sent to the room occupied by this booking.
  if (classification.repair || classification.safety) {
    const bookingId = data.booking_id;

    await refreshRooms();

    const occupied = rooms.find(
      room => room.occupied_by === bookingId
    );

    if (occupied) {
      pendingRepairs.add(occupied.room);
      console.log("REPAIR QUEUED:", occupied.room);
    } else {
      console.log("Could not identify occupied room for repair.");
    }
  }
}

async function processRepairs() {
  await refreshRooms();

  for (const roomNumber of pendingRepairs) {
    const room = getRoom(roomNumber);

    if (!room) continue;

    if (!room.occupied_by) {
      continue;
    }

    try {
      await api("/repair", "POST", {
        room: roomNumber
      });

      pendingRepairs.delete(roomNumber);

      console.log("REPAIR REQUEST SENT:", roomNumber);

      await sleep(500);

    } catch (error) {
      console.log(
        `Repair pending for ${roomNumber}:`,
        error.message
      );
    }
  }
}

// ---------------- NOTICE HANDLING ----------------

async function handleNotice(text) {
  console.log("\nIMPORTANT HOTEL NOTICE:", text);

  const roomNumbers = [
    ...new Set(
      (text.match(/\b[1-4]0[1-5]\b/g) || [])
        .map(Number)
    )
  ];

  if (roomNumbers.length === 0) {
    console.log("Notice needs manual review:", text);
    return;
  }

  const deadlineMatch = text.match(/\bat\s+(\d{1,2}):(\d{2})\b/i);
  const durationMatch = text.match(/\bstay that way for\s+(\d+)\s+hour/i);
  const deadlineMinutes = deadlineMatch
    ? Number(deadlineMatch[1]) * 60 + Number(deadlineMatch[2])
    : hotelTimeMinutes;
  const holdUntil = deadlineMinutes === null
    ? Number.POSITIVE_INFINITY
    : deadlineMinutes + (durationMatch ? Number(durationMatch[1]) : 1) * 60;

  for (const number of roomNumbers) {
    noticeRoomHoldUntil.set(number, holdUntil);
  }

  console.log("Rooms requiring attention:", roomNumbers);

  await refreshBookings(true);
  await refreshRooms();

  // Move guests only when the notice specifically requires it.
  for (const number of roomNumbers) {
    const room = getRoom(number);

    if (!room || !room.occupied_by) continue;

    const bookingId = room.occupied_by;

    console.log(
      `NOTICE: Guest ${bookingId} must leave room ${number}`
    );

    const moved = await assignGuest(
      bookingId,
      roomNumbers
    );

    if (!moved) {
      console.log(
        `URGENT: Could not move booking ${bookingId} from ${number}`
      );
    }
  }

  await cleanAvailableRooms();
}

async function maintainNoticeRooms() {
  const activeNoticeRooms = getActiveNoticeRooms();
  if (activeNoticeRooms.length === 0) return;

  await refreshRooms();

  for (const number of activeNoticeRooms) {
    const room = getRoom(number);

    if (!room) continue;

    if (room.occupied_by !== null) {
      const bookingId = room.occupied_by;

      await assignGuest(
        bookingId,
        activeNoticeRooms
      );

      await refreshRooms();
    }
  }

  await cleanAvailableRooms();
}

// ---------------- EVENT PROCESSING ----------------

async function processEvent(event) {
  if (handledEvents.has(event.event_id)) return;

  const data = event.data || {};

  console.log(
    `\nEVENT ${event.event_id}: ${event.type} at ${event.occurred_at}`
  );

  try {
    switch (event.type) {

      case "guest.arrived":
        pendingArrivals.add(data.booking_id);
        await assignGuest(data.booking_id);
        break;

      case "guest.checked_out":
        if (data.room) {
          pendingCleaning.add(data.room);
        }

        await refreshRooms();
        await cleanAvailableRooms();
        break;

      case "message.received":
        await handleMessage(data);
        break;

      case "notice":
        await handleNotice(data.text || "");
        break;

      case "booking.cancelled":
        console.log("Booking cancelled:", data.booking_id);
        pendingArrivals.delete(data.booking_id);
        break;

      case "booking.changed":
        console.log("Booking updated:", data.booking_id);
        await refreshBookings(true);
        break;

      case "cleaning.finished":
        if (data.room) {
          pendingCleaning.delete(data.room);
        }
        await refreshRooms();
        break;

      case "repair.finished":
        if (data.room) {
          pendingRepairs.delete(data.room);
        }
        await refreshRooms();
        break;

      default:
        console.log("No action required.");
    }

    handledEvents.add(event.event_id);

  } catch (error) {
    console.log("Event processing error:", error.message);
  }
}

async function pollEvents() {
  const result = await api(`/events?after=${eventCursor}`);

  const events = result.events || [];

  for (const event of events) {
    await processEvent(event);
  }

  if (typeof result.next === "number") {
    eventCursor = result.next;
  }
}

// ---------------- RETRY PENDING ARRIVALS ----------------

async function retryArrivals() {
  for (const bookingId of pendingArrivals) {
    const assigned = await assignGuest(bookingId);

    if (assigned) {
      pendingArrivals.delete(bookingId);
    }

    await sleep(300);
  }
}

// ---------------- MAIN PROGRAM ----------------

async function main() {
  console.log("====================================");
  console.log(" HOTEL AUTOMATION STARTED");
  console.log("====================================");

  const initialStatus = await api("/status");
  console.log("Initial hotel time:", initialStatus.hotel_time);

  if (initialStatus.finished) {
    console.log("\nHOTEL DAY FINISHED.");
    console.log("Hotel automation stopped.");
    return;
  }

  await refreshRooms();
  await refreshBookings(true);

  // Clean any currently empty dirty rooms.
  await cleanAvailableRooms();

  while (running) {
    try {
      const status = await api("/status");

      if (status.finished) {
        console.log("\nHOTEL DAY FINISHED.");
        running = false;
        break;
      }

      // Refresh live room status.
      await refreshRooms();

      // Refresh booking report periodically.
      await refreshBookings();

      // Process new events.
      await pollEvents();

      // Retry arrivals waiting for suitable rooms.
      await retryArrivals();

      // Process pending repair requests.
      await processRepairs();

      // Continue cleaning and notice work.
      await cleanAvailableRooms();
      await maintainNoticeRooms();

      console.log(
        `\nHotel time: ${status.hotel_time} | ` +
        `Rooms: ${rooms.length} | ` +
        `Waiting arrivals: ${pendingArrivals.size}`
      );

    } catch (error) {
      console.log("MAIN LOOP ERROR:", error.message);
    }

    await sleep(POLL_INTERVAL);
  }

  console.log("Hotel automation stopped.");
}

main().catch(error => {
  if (
    error.message.includes("410") &&
    error.message.toLowerCase().includes("hotel day is over")
  ) {
    console.log("\nHOTEL DAY FINISHED.");
  } else {
    console.error("FATAL ERROR:", error.message);
  }
});
