
require("dotenv").config();

async function testConnection() {
  try {
    const response = await fetch(
      `${process.env.HOTEL_API_URL}/rooms`,
      {
        headers: {
          Authorization: `Bearer ${process.env.HOTEL_API_KEY}`
        }
      }
    );

    console.log("Status:", response.status);

    const data = await response.json();

    console.log(JSON.stringify(data, null, 2));

  } catch (error) {
    console.error("Error:", error.message);
  }
}

testConnection();
