const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");
const { GoogleGenerativeAI } = require("@google/generative-ai");

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
dotenv.config();
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
require('dotenv').config();
async function generateGlossary() {
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json",
    },
  });

  const glossary = {};

  for (const letter of LETTERS) {
    console.log(`🧠 Generating medical terms for "${letter}"...`);

//     const prompt = `
// Return EXACTLY 20 common medical terms starting with "${letter}".

// JSON ONLY:
// [
//   {
//     "term": "",
//     "definition": "",
//     "category": ""
//   }
// ]
// `;
const prompt = `Medical terms starting with "${letter.toUpperCase()}": term, definition, pronunciation, category, example, relatedTerms, references. JSON array format.`;

    const result = await model.generateContent(prompt);
    const text = result.response.text();

    try {
      glossary[letter] = JSON.parse(text);
    } catch (err) {
      console.error(`❌ Failed parsing JSON for letter ${letter}`);
      glossary[letter] = [];
    }
  }

  // Ensure data folder exists
  const outputDir = path.join(__dirname, "../data");
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir);
  }

  // Write JSON file
  const outputPath = path.join(outputDir, "medical_glossary.json");
  fs.writeFileSync(outputPath, JSON.stringify(glossary, null, 2));

  console.log("✅ medical_glossary.json created successfully!");
}

generateGlossary().catch(console.error);
