/**
 * One-time: create DynamoDB table Nurse-DailyDoses
 *   PK: monthKey (S) e.g. 2026-03
 *   SK: day (S) 01–31
 * Run: node scripts/createDailyDosesTable.js
 */
require('dotenv').config();
const AWS = require('aws-sdk');
const config = require('../config');

AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

const dynamodb = new AWS.DynamoDB();

const TABLE = 'Nurse-DailyDoses';

async function main() {
  try {
    await dynamodb.describeTable({ TableName: TABLE }).promise();
    console.log(`Table ${TABLE} already exists.`);
    return;
  } catch (e) {
    if (e.code !== 'ResourceNotFoundException') throw e;
  }

  await dynamodb
    .createTable({
      TableName: TABLE,
      KeySchema: [
        { AttributeName: 'monthKey', KeyType: 'HASH' },
        { AttributeName: 'day', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'monthKey', AttributeType: 'S' },
        { AttributeName: 'day', AttributeType: 'S' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
    })
    .promise();

  console.log(`Created ${TABLE}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
