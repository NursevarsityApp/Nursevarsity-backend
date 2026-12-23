#!/bin/bash

# Script to check if GEMINI_API_KEY exists in Kubernetes secret
# Usage: ./scripts/check-gemini-secret.sh

NAMESPACE="nursevarsity"
SECRET_NAME="nursevarsity-exam-secrets"

echo "🔍 Checking for GEMINI_API_KEY in Kubernetes secret..."
echo "Namespace: $NAMESPACE"
echo "Secret: $SECRET_NAME"
echo ""

# Check if secret exists
if ! kubectl get secret "$SECRET_NAME" -n "$NAMESPACE" &>/dev/null; then
    echo "❌ Secret '$SECRET_NAME' does not exist in namespace '$NAMESPACE'"
    exit 1
fi

echo "✅ Secret '$SECRET_NAME' exists"
echo ""

# Get all keys from the secret
echo "📋 All keys in the secret:"
kubectl get secret "$SECRET_NAME" -n "$NAMESPACE" -o jsonpath='{.data}' | jq -r 'keys[]' 2>/dev/null || kubectl get secret "$SECRET_NAME" -n "$NAMESPACE" -o json | jq -r '.data | keys[]'

echo ""
echo "🔑 Checking for GEMINI_API_KEY..."

# Check if GEMINI_API_KEY exists
if kubectl get secret "$SECRET_NAME" -n "$NAMESPACE" -o jsonpath='{.data.GEMINI_API_KEY}' &>/dev/null; then
    echo "✅ GEMINI_API_KEY exists in the secret"
    
    # Get the value (base64 decoded, but only show first/last few chars for security)
    API_KEY_VALUE=$(kubectl get secret "$SECRET_NAME" -n "$NAMESPACE" -o jsonpath='{.data.GEMINI_API_KEY}' | base64 -d 2>/dev/null || echo "")
    
    if [ -z "$API_KEY_VALUE" ]; then
        echo "⚠️  WARNING: GEMINI_API_KEY exists but appears to be empty"
    else
        KEY_LENGTH=${#API_KEY_VALUE}
        KEY_PREVIEW="${API_KEY_VALUE:0:10}...${API_KEY_VALUE: -4}"
        echo "   Key length: $KEY_LENGTH characters"
        echo "   Key preview: $KEY_PREVIEW"
        echo "   ✅ GEMINI_API_KEY is set and has a value"
    fi
else
    echo "❌ GEMINI_API_KEY does NOT exist in the secret"
    echo ""
    echo "📝 To add GEMINI_API_KEY to the secret, run:"
    echo ""
    echo "kubectl create secret generic $SECRET_NAME \\"
    echo "  --from-literal=GEMINI_API_KEY='your-api-key-here' \\"
    echo "  --dry-run=client -o yaml | kubectl apply -f -"
    echo ""
    echo "Or if the secret already has other keys, use:"
    echo ""
    echo "kubectl patch secret $SECRET_NAME -n $NAMESPACE -p '{\"data\":{\"GEMINI_API_KEY\":\"'$(echo -n 'your-api-key-here' | base64)'\"}}'"
    exit 1
fi

echo ""
echo "✅ Check complete!"
