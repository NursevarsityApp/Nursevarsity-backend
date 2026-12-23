// const { Pool } = require('pg');
// require('dotenv').config();

// const pool = new Pool({
//   user: process.env.PG_USER,
//   host: process.env.PG_HOST,
//   database: process.env.DATA_BASE,
//   password: process.env.PG_PASSWORD,
//   port: process.env.PG_PORT,
//   ssl: { rejectUnauthorized: false },
//   max: 10,              // 👈 IMPORTANT
//   idleTimeoutMillis: 30000,
//   connectionTimeoutMillis: 2000,
// });

// // CommonJS export (for require)
// module.exports = pool;




const { Pool } = require('pg');
const pool = new Pool({
    user: process.env.PG_USER,
    host: process.env.PG_HOST,
    database: process.env.DATA_BASE,
    password: process.env.PG_PASSWORD,
    port: process.env.PG_PORT,
    ssl: {
      rejectUnauthorized: false, // Optional: required if RDS uses SSL
    },
  });

  pool.connect().then(()=>console.log("Connected")).catch((err)=>console.log(err))
  
  module.exports = pool;
