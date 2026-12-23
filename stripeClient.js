const Stripe = require("stripe");

const EPHEMERAL_KEY_API_VERSION = "2024-06-20";

function useStripeSandbox() {
  const flag = (process.env.STRIPE_USE_SANDBOX ?? "true").toLowerCase();
  return flag !== "false" && flag !== "0" && flag !== "no";
}

function getStripeSecretKey() {
  if (useStripeSandbox()) {
    // Never use legacy STRIPE_SECRET_KEY — it points at an old test account (Pacl7D).
    return process.env.STRIPE_SECRET_KEY_TEST || null;
  }
  if (process.env.NODE_ENV === "production") {
    return (
      process.env.STRIPE_SECRET_KEY_LIVE ||
      process.env.STRIPE_SECRET_KEY_TEST ||
      null
    );
  }
  return process.env.STRIPE_SECRET_KEY_TEST || process.env.STRIPE_SECRET_KEY_LIVE || null;
}

function getStripeKeyHint() {
  const key = getStripeSecretKey();
  if (!key) {
    return { sandbox: useStripeSandbox(), mode: "unset" };
  }
  const accountId = key.split("_")[2]?.slice(0, 6) || "unknown";
  return {
    sandbox: useStripeSandbox(),
    keyPrefix: `${key.slice(0, 12)}...`,
    accountId,
  };
}

const stripeSecretKey = getStripeSecretKey();
if (!stripeSecretKey) {
  console.error(
    "Stripe secret key missing. Set STRIPE_SECRET_KEY_TEST (sandbox) or STRIPE_SECRET_KEY_LIVE (live).",
  );
} else if (useStripeSandbox()) {
  console.log("Stripe: sandbox/test mode enabled");
}

const stripe = Stripe(stripeSecretKey);

async function resolveStripeCustomer({ email, name, customerId }) {
  if (customerId) {
    try {
      return await stripe.customers.retrieve(customerId);
    } catch (err) {
      console.warn("Stripe customer lookup failed, creating a new customer:", err.message);
    }
  }

  if (email) {
    const existingCustomers = await stripe.customers.list({ email, limit: 1 });
    if (existingCustomers.data.length > 0) {
      return existingCustomers.data[0];
    }
  }

  return stripe.customers.create({ email, name });
}

module.exports = {
  stripe,
  EPHEMERAL_KEY_API_VERSION,
  resolveStripeCustomer,
  useStripeSandbox,
  getStripeKeyHint,
};
