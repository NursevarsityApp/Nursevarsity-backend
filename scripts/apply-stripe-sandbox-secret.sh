#!/usr/bin/env bash
# Apply Stripe sandbox secret to EKS (TestFlight). Requires kubectl + AWS access.
# Usage: STRIPE_SECRET_KEY_TEST='sk_test_...' ./scripts/apply-stripe-sandbox-secret.sh

set -euo pipefail

NAMESPACE="${NAMESPACE:-nursevarsity}"
SECRET_NAME="${SECRET_NAME:-nursevarsity-exam-secrets}"
AWS_REGION="${AWS_REGION:-us-east-2}"
CLUSTER_NAME="${CLUSTER_NAME:-nursevarsity-exam-cluster}"
KEY="${STRIPE_SECRET_KEY_TEST:-}"

require_kubectl_cluster() {
  if ! command -v kubectl >/dev/null 2>&1; then
    echo "kubectl is not installed."
    exit 1
  fi

  local ctx
  ctx="$(kubectl config current-context 2>/dev/null || true)"
  echo "kubectl context: ${ctx:-<none>}"

  if ! kubectl cluster-info >/dev/null 2>&1; then
    echo ""
    echo "Cannot reach the Kubernetes API (connection refused or wrong context)."
    echo "Your context may be docker-desktop/minikube while the cluster is not running."
    echo ""
    echo "For production NurseVarsity API on EKS, run:"
    echo "  aws eks update-kubeconfig --region ${AWS_REGION} --name ${CLUSTER_NAME}"
    echo "  kubectl config use-context arn:aws:eks:${AWS_REGION}:<account>:cluster/${CLUSTER_NAME}"
    echo "  kubectl get ns ${NAMESPACE}"
    echo ""
    echo "Then re-run this script from NursevarsityBE/:"
    echo "  ./scripts/apply-stripe-sandbox-secret.sh"
    exit 1
  fi
}

require_kubectl_cluster

if [[ -z "$KEY" ]]; then
  if [[ -f .env ]]; then
    KEY=$(grep -E '^STRIPE_SECRET_KEY_TEST=' .env | cut -d= -f2- | tr -d '"' | tr -d "'")
  fi
fi

if [[ -z "$KEY" || "$KEY" != sk_test_* ]]; then
  echo "Set STRIPE_SECRET_KEY_TEST (sk_test_...) in env or NursevarsityBE/.env"
  exit 1
fi

B64=$(echo -n "$KEY" | base64)

echo "Removing legacy STRIPE_SECRET_KEY (old Pacl7D account) if present..."
kubectl patch secret "$SECRET_NAME" -n "$NAMESPACE" \
  --type='json' \
  -p='[{"op": "remove", "path": "/data/STRIPE_SECRET_KEY"}]' \
  2>/dev/null || true

echo "Patching $SECRET_NAME in $NAMESPACE with STRIPE_SECRET_KEY_TEST..."
kubectl patch secret "$SECRET_NAME" -n "$NAMESPACE" \
  --type='json' \
  -p="[{\"op\": \"add\", \"path\": \"/data/STRIPE_SECRET_KEY_TEST\", \"value\": \"$B64\"}]" \
  2>/dev/null || kubectl patch secret "$SECRET_NAME" -n "$NAMESPACE" \
  --type='json' \
  -p="[{\"op\": \"replace\", \"path\": \"/data/STRIPE_SECRET_KEY_TEST\", \"value\": \"$B64\"}]"

echo "Applying configmap (STRIPE_USE_SANDBOX=true)..."
kubectl apply -f k8s/configmap.yaml -n "$NAMESPACE"

echo "Restarting deployment..."
kubectl rollout restart deployment/nursevarsity-app -n "$NAMESPACE"
kubectl rollout status deployment/nursevarsity-app -n "$NAMESPACE" --timeout=300s

echo "Done. Verify: curl https://api.nursevarsity.com/health — stripe.accountId should be SE7Cd."
