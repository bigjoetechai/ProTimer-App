# Deploying ProTimer Global Live to Google Cloud Run (Free Tier)

Host your own permanent **ProTimer Global Live** real-time relay and mobile phone viewer on **Google Cloud Run** so church speakers, stage managers, and remote team members anywhere in the world can watch your timer and cue list live with zero sign-in required.

## Why These Settings Stay $0/Month (Always Free Tier)
- `--max-instances=1` keeps all connected remote phones on the exact same real-time SSE instance and prevents unexpected scaling costs.
- `--min-instances=0` automatically scales to zero when no church service or event is running.
- `--memory=256Mi` and `--cpu=1` fit comfortably inside Google Cloud Run's Always Free tier (2 million requests/month).
- `--timeout=3600` keeps mobile phone real-time streams connected smoothly for long services.

## 1-Command Deployment (Google Cloud Shell or Local CLI)

1. Open [Google Cloud Shell](https://shell.cloud.google.com/) (or install the `gcloud` CLI locally).
2. Clone your repository and enter it:
   ```bash
   git clone https://github.com/bigjoetechai/ProTimer-App.git
   cd ProTimer-App
   ```
3. Run the deploy command (replace `YOUR_PROJECT_ID` with your Google Cloud Project ID):
   ```bash
   gcloud config set project YOUR_PROJECT_ID

   gcloud run deploy protimer-live \
     --source . \
     --region us-central1 \
     --allow-unauthenticated \
     --max-instances 1 \
     --min-instances 0 \
     --memory 256Mi \
     --cpu 1 \
     --timeout 3600
   ```
4. When finished, Google Cloud prints your permanent HTTPS URL, for example:
   ```text
   https://protimer-live-xxxxxxxxxx-uc.a.run.app
   ```

## Optional: Lock Room Creation with a Private Church Access Key
If you want only your production team to create live links on your Cloud Run URL (viewers still need no login), set `PROTIMER_CLOUD_KEY` when deploying:

```bash
gcloud run deploy protimer-live \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --max-instances 1 \
  --min-instances 0 \
  --memory 256Mi \
  --cpu 1 \
  --timeout 3600 \
  --set-env-vars="PROTIMER_CLOUD_KEY=choose-a-strong-passphrase"
```

## Connect Your Compiled ProTimer Desktop App
1. Open the ProTimer desktop app and click **Global Live**.
2. Click **Cloud Server**, paste your Cloud Run URL (and optional Relay Key if you set one), and click **Test & Save**.
3. Click **Generate Global Live Link** and share the generated link or QR code with anyone in the world.
