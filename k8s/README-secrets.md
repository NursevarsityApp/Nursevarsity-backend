# Kubernetes Secrets Management

## Check if GEMINI_API_KEY exists in secret

### Quick Check Command:
```bash
kubectl get secret nursevarsity-exam-secrets -n nursevarsity -o jsonpath='{.data.GEMINI_API_KEY}' && echo "✅ GEMINI_API_KEY exists" || echo "❌ GEMINI_API_KEY does NOT exist"
```

### Detailed Check (shows all keys):
```bash
kubectl get secret nursevarsity-exam-secrets -n nursevarsity -o json | jq -r '.data | keys[]'
```

### View GEMINI_API_KEY value (base64 decoded):
```bash
kubectl get secret nursevarsity-exam-secrets -n nursevarsity -o jsonpath='{.data.GEMINI_API_KEY}' | base64 -d
```

### Using the check script:
```bash
./scripts/check-gemini-secret.sh
```

---

## Add GEMINI_API_KEY to existing secret

### Option 1: Patch the existing secret (Recommended)
```bash
# Replace 'YOUR_GEMINI_API_KEY' with your actual API key
kubectl patch secret nursevarsity-exam-secrets -n nursevarsity \
  --type='json' \
  -p='[{"op": "add", "path": "/data/GEMINI_API_KEY", "value": "'$(echo -n 'YOUR_GEMINI_API_KEY' | base64)'"}]'
```

### Option 2: Edit secret directly
```bash
kubectl edit secret nursevarsity-exam-secrets -n nursevarsity
```
Then add:
```yaml
data:
  GEMINI_API_KEY: <base64-encoded-value>
```

To base64 encode your API key:
```bash
echo -n 'YOUR_GEMINI_API_KEY' | base64
```

### Option 3: Recreate secret with all keys (if you have all values)
```bash
kubectl create secret generic nursevarsity-exam-secrets \
  --from-literal=GEMINI_API_KEY='YOUR_GEMINI_API_KEY' \
  --from-literal=OTHER_KEY='other-value' \
  --dry-run=client -o yaml | kubectl apply -f -
```

---

## Verify the secret is loaded in pods

After adding the secret, verify it's available in running pods:

```bash
# List pods
kubectl get pods -n nursevarsity

# Check environment variables in a pod
kubectl exec -n nursevarsity <pod-name> -- env | grep GEMINI_API_KEY

# Or check if the key exists (without showing value)
kubectl exec -n nursevarsity <pod-name> -- sh -c 'if [ -n "$GEMINI_API_KEY" ]; then echo "✅ GEMINI_API_KEY is set"; else echo "❌ GEMINI_API_KEY is NOT set"; fi'
```

---

## Restart pods after updating secret

After updating the secret, you need to restart the pods for them to pick up the new environment variable:

```bash
# Restart deployment
kubectl rollout restart deployment/nursevarsity-app -n nursevarsity

# Or delete pods (they will be recreated)
kubectl delete pods -n nursevarsity -l app=nursevarsity-app
```

---

## Current Secret Configuration

The secret `nursevarsity-exam-secrets` is referenced in:
- `k8s/service.yaml` (line 30-31) - Main app deployment

Both use `envFrom` which loads all keys from the secret as environment variables.

---

## Stripe — TestFlight / sandbox (current)

Mobile TestFlight uses **sandbox** keys. Backend must use the **same** Stripe test account.

| Setting | Value |
|---------|--------|
| Mobile `.env` | `STRIPE_USE_SANDBOX=true`, `STRIPE_PUBLISHABLE_KEY_TEST=pk_test_51SE7Cd...` |
| EKS configmap | `STRIPE_USE_SANDBOX=true` (in `k8s/configmap.yaml`) |
| EKS secret | `STRIPE_SECRET_KEY_TEST=sk_test_51SE7Cd...` (same account as pk_test above) |

**Do not** rely on legacy `STRIPE_SECRET_KEY` (old `Pacl7D` account) — it causes `No such payment_intent`.

### Apply sandbox secret to EKS

From `NursevarsityBE/` (requires kubectl):

```bash
./scripts/apply-stripe-sandbox-secret.sh
```

Or manually patch and restart:

```bash
kubectl patch secret nursevarsity-exam-secrets -n nursevarsity \
  --type='json' \
  -p='[{"op": "add", "path": "/data/STRIPE_SECRET_KEY_TEST", "value": "'$(echo -n 'sk_test_YOUR_SE7Cd_KEY' | base64)'"}]'

kubectl apply -f k8s/configmap.yaml -n nursevarsity
kubectl rollout restart deployment/nursevarsity-app -n nursevarsity
```

### When going live on App Store

1. Set `STRIPE_USE_SANDBOX=false` in mobile `.env` and EKS configmap  
2. Set `STRIPE_SECRET_KEY_LIVE` on EKS  
3. Rebuild app and redeploy backend  

---

## Daily notifications (daily boost)

Daily boost notifications run **inside the app** via node-cron at 6:00 AM UTC every day. The previous Kubernetes CronJob for this was removed; if you still have it in the cluster, remove it to avoid duplicate runs:

```bash
kubectl delete cronjob daily-notification-job -n nursevarsity --ignore-not-found
```
