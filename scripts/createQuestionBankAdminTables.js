require('dotenv').config();

const config = require('../config');
const {
  DynamoDBClient,
  CreateTableCommand,
  DescribeTableCommand,
  waitUntilTableExists,
} = require('@aws-sdk/client-dynamodb');

const REGION = config.AWS_REGION || process.env.AWS_REGION || 'us-east-2';

const TABLES = [
  {
    TableName: 'Nurse-QBCourses',
    AttributeDefinitions: [
      { AttributeName: 'program', AttributeType: 'S' },
      { AttributeName: 'courseId', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'program', KeyType: 'HASH' },
      { AttributeName: 'courseId', KeyType: 'RANGE' },
    ],
    BillingMode: 'PAY_PER_REQUEST',
  },
  {
    TableName: 'Nurse-QBModules',
    AttributeDefinitions: [
      { AttributeName: 'courseId', AttributeType: 'S' },
      { AttributeName: 'moduleId', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'courseId', KeyType: 'HASH' },
      { AttributeName: 'moduleId', KeyType: 'RANGE' },
    ],
    BillingMode: 'PAY_PER_REQUEST',
  },
  {
    TableName: 'Nurse-QBQuestions',
    AttributeDefinitions: [
      { AttributeName: 'listKey', AttributeType: 'S' },
      { AttributeName: 'sortKey', AttributeType: 'S' },
      { AttributeName: 'questionId', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'listKey', KeyType: 'HASH' },
      { AttributeName: 'sortKey', KeyType: 'RANGE' },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'questionId-index',
        KeySchema: [{ AttributeName: 'questionId', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      },
    ],
    BillingMode: 'PAY_PER_REQUEST',
  },
  {
    TableName: 'Nurse-QBNCLEXMeta',
    AttributeDefinitions: [
      { AttributeName: 'PK', AttributeType: 'S' },
      { AttributeName: 'SK', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'PK', KeyType: 'HASH' },
      { AttributeName: 'SK', KeyType: 'RANGE' },
    ],
    BillingMode: 'PAY_PER_REQUEST',
  },
];

function ddbClient() {
  // Uses AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY if present, otherwise uses
  // the environment/role credentials (recommended on EKS).
  return new DynamoDBClient({ region: REGION });
}

async function tableExists(client, tableName) {
  try {
    await client.send(new DescribeTableCommand({ TableName: tableName }));
    return true;
  } catch (err) {
    if (err?.name === 'ResourceNotFoundException') return false;
    throw err;
  }
}

async function createIfMissing(client, spec) {
  const exists = await tableExists(client, spec.TableName);
  if (exists) {
    console.log(`✅ ${spec.TableName} already exists`);
    return;
  }

  console.log(`➕ Creating ${spec.TableName}...`);
  await client.send(new CreateTableCommand(spec));
  await waitUntilTableExists(
    { client, maxWaitTime: 120 },
    { TableName: spec.TableName }
  );
  console.log(`✅ Created ${spec.TableName}`);
}

async function main() {
  console.log(`Initializing DynamoDB tables for Question Bank Admin (region=${REGION})`);
  const client = ddbClient();

  for (const spec of TABLES) {
    await createIfMissing(client, spec);
  }

  console.log('Done.');
}

main().catch((err) => {
  console.error('Failed to initialize tables:', err);
  process.exitCode = 1;
});

