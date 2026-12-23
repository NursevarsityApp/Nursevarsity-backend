#!/bin/bash

# Script to add GEMINI_API_KEY to Kubernetes secret
# Usage: ./scripts/add-gemini-secret.sh YOUR_API_KEY_HERE

if [ -z "$1" ]; then
    echo "❌ Error: Please provide your GEMINI_API_KEY as an argument"
    echo "Usage: ./scripts/add-gemini-secret.sh YOUR_API_KEY_HERE"
    exit 1
fi

NAMESPACE="nursevarsity"
SECRET_NAME="nursevarsity-exam-secrets"
API_KEY="$1"

echo "🔐 Adding GEMINI_API_KEY to secret '$SECRET_NAME' in namespace '$NAMESPACE'..."

# Base64 encode the API key
ENCODED_KEY=$(echo -n "$API_KEY" | base64)

# Patch the secret
kubectl patch secret "$SECRET_NAME" -n "$NAMESPACE" \
  --type='json' \
  -p="[{\"op\": \"add\", \"path\": \"/data/GEMINI_API_KEY\", \"value\": \"$ENCODED_KEY\"}]"

if [ $? -eq 0 ]; then
    echo "✅ Successfully added GEMINI_API_KEY to secret"
    echo ""
    echo "🔄 Restarting deployment to pick up the new environment variable..."
    kubectl rollout restart deployment/nursevarsity-app -n "$NAMESPACE"
    echo ""
    echo "✅ Done! The pods will restart and pick up the new GEMINI_API_KEY"
    echo ""
    echo "📋 To verify, run:"
    echo "   kubectl get secret $SECRET_NAME -n $NAMESPACE -o json | jq -r '.data | keys[]' | grep GEMINI"
else
    echo "❌ Failed to add GEMINI_API_KEY"
    exit 1
fi
