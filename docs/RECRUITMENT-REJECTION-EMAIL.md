# Recruitment rejection email

In **HR → Recruitment → Not Shortlisted**, an administrator can select **Rejection email** on an applicant card. Review the sender, candidate email, vacancy and message, then select **Send rejection email**. Saving a decision or dragging a candidate never sends a message.

The server checks the active administrator and MFA, the organisation, the saved Not Shortlisted stage and the preview. Internal notes, scores and CVs are not included. A send accepted by the email provider is recorded against that application, with timestamp, administrator and provider ID. “Sent” does not mean opened or delivered to the inbox.

Only a definitive provider rejection permits an administrator to retry from a new preview. A pending or uncertain attempt blocks further sends: reconcile the provider log first. There is no background retry or bulk send.

Deploy the migration and the `send-rejection-email` Supabase function before releasing the Hub frontend. It uses the existing `RESEND_API_KEY`. Set `RECRUITMENT_EMAIL_FROM` if a dedicated verified sending address is desired; otherwise the function uses the existing `EMAIL_FROM`, with the interview sender default as a fallback. Use only a designated test mailbox to test real delivery. Never test by sending to an applicant.
