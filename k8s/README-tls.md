# API TLS (`api.nursevarsity.com`)

The ALB ingress uses an ACM certificate in **us-east-2** (see `alb.ingress.kubernetes.io/certificate-arn` in `service.yaml`).

DNS for `nursevarsity.com` is on **Namecheap** (`dns1.namecheaphosting.com`). API points to the EKS ALB via CNAME.

## Renewal in progress (Dec 2026)

| Item | Value |
|------|--------|
| Old cert (expired) | `arn:aws:acm:us-east-2:741044885332:certificate/ffcc6469-b46b-4ae3-a85d-e4b72c7c5748` |
| **New cert** (replace ingress ARN after **Issued**) | `arn:aws:acm:us-east-2:741044885332:certificate/4f7288df-a78f-497a-b8ee-5a932ab03027` |
| ACM validation CNAME **host** | `_59f40443ca5a2ad5302a8741628877f2.api` |
| ACM validation CNAME **target** | `_83200a0bb883f21a75123118db82eeb2.xlfgrmvvlj.acm-validations.aws.` |

Check status:

```bash
aws acm describe-certificate \
  --certificate-arn arn:aws:acm:us-east-2:741044885332:certificate/4f7288df-a78f-497a-b8ee-5a932ab03027 \
  --region us-east-2 \
  --query 'Certificate.Status' --output text
```

## If CI or clients report `certificate has expired`

1. **AWS Console** → Certificate Manager (us-east-2) → confirm status of the cert attached to the ingress.
2. **Request a new public certificate** for `api.nursevarsity.com` (DNS validation).
3. Add the **CNAME validation record(s)** to your DNS host for `nursevarsity.com`.
4. Wait until ACM status is **Issued**.
5. Update `k8s/service.yaml`:
   ```yaml
   alb.ingress.kubernetes.io/certificate-arn: arn:aws:acm:us-east-2:741044885332:certificate/<NEW_ID>
   ```
6. Apply and confirm the listener uses the new cert:
   ```bash
   aws eks update-kubeconfig --region us-east-2 --name nursevarsity-exam-cluster
   kubectl apply -f k8s/service.yaml -n nursevarsity
   ```
7. Verify:
   ```bash
   curl -fsS https://api.nursevarsity.com/health
   ```

Expired certs cannot always be auto-renewed in place (`RenewalEligibility: INELIGIBLE`); issuing a **new** cert and updating the ingress ARN is the usual fix.

CI runs an **in-cluster** `/health` check so deploys are not blocked solely by edge TLS; public HTTPS is still required for mobile, web, and TestFlight.