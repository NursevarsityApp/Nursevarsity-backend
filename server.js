

const http = require("http");
const app = require("./app");
const socketIo = require("socket.io");
const port = process.env.PORT || 3000;
const config = require("./config");
const AWS = require("aws-sdk");
const dotenv = require("dotenv");
dotenv.config();
const server = http.createServer(app);
AWS.config.update({
  region: config.AWS_REGION,
  accessKeyId: config.AWS_ACCESS_KEY_ID,
  secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
});

const jwt = require("jsonwebtoken");

const io = socketIo(server, {
  cors: {
    origin: ["https://nursevarsity.com", "https://www.nursevarsity.com", "https://api.nursevarsity.com"],
    methods: ["GET", "POST"],
    credentials: true,
  },
  transports: ["websocket", "polling"], // explicitly allow WebSocket first
});

io.use((socket, next) => {
  const token =
    socket.handshake.auth?.token ||
    (socket.handshake.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) {
    return next(new Error('Unauthorized'));
  }
  try {
    const secret = process.env.SECRET_KEY;
    const payload = jwt.verify(token, secret);
    socket.userId = payload._id;
    next();
  } catch {
    next(new Error('Unauthorized'));
  }
});

io.on("connection", (socket) => {
  console.log("New client connected");

  socket.on("joinGroup", ({ groupId }) => {
    socket.join(groupId);
  });

  socket.on("leaveGroup", ({ groupId }) => {
    socket.leave(groupId);
  });

  socket.on("sendMessage", async ({ groupId, message }) => {
    io.to(groupId).emit("receiveMessage", message);

  });
  

  socket.on("likeMessage", ({ groupId, messageId }) => {
    io.to(groupId).emit("messageLiked", { messageId });
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected");
  });
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Server is running on port ${port}`);
});