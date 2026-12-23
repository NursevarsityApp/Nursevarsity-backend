
import * as OneSignal from '@onesignal/node-onesignal';

export const sendnotificationforplacebid = async (mess, uniqId, heading,endpoint) => {
  const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID;

  const configuration = OneSignal.createConfiguration({
    organizationApiKey: process.env.ORGANISE_ID,
    restApiKey: process.env.REST_API_KEY,
  });

  const client = new OneSignal.DefaultApi(configuration);

  const notification = new OneSignal.Notification();

  // Required fields
  notification.app_id = ONESIGNAL_APP_ID;
  notification.include_aliases = { external_id: [String(uniqId)] }; // map device by external user ID
  // notification.included_segments = ["nursevarsity Test"];
  notification.contents = { en: mess };
  notification.headings = { en: heading };

  // Sound settings
  notification.android_sound = "default"; // test first with default
  notification.ios_sound = "default"; // test first, then switch to custom_sound.mp3 if exists in Xcode
  notification.app_url = `nursevarsity://${endpoint}`
  // Optional: set target channel
  notification.target_channel = "push";

  // Send notification
  try {
    const { id } = await client.createNotification(notification);

    // Fetch notification details (optional)
    const response = await client.getNotification(ONESIGNAL_APP_ID, id);
    return response;
  } catch (error) {
    throw error;
  }
};

import rateLimit from "express-rate-limit";

export const rateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: {
    status: 429,
    error: "Too many requests, please try again later."
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    // If user is logged in → use user ID, otherwise fallback to IPv6-safe IP
    const userId = req.user?._id;
    return userId ? `user:${userId}` : ipKeyGenerator(req);
  },
});


function ipKeyGenerator(req) {
  // Use IPv6-safe IP extraction
  const ip =
    req.headers['x-forwarded-for']?.split(',').shift() || 
    req.socket?.remoteAddress || 
    'unknown_ip';
  return `ip:${ip}`;
}

