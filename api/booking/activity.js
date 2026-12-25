import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { notificationNeedsAttention, notificationEventType, notificationOwnerAction } from '../_notification-display.js';

export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const sb = getSupabase();

  if (req.method === 'GET') {
    const { bookingId } = req.query;
    if (!isUuid(bookingId)) return res.status(400).json({ error: 'A valid bookingId is required' });

    // Fetch activity events and notification log in parallel
    const [activityRes, notifRes] = await Promise.all([
      sb.from('activity_logs')
        .select('*')
        .eq('booking_id', bookingId)
        .order('created_at', { ascending: true }),
      sb.from('notification_log')
        .select('id, channel, notification_type, recipient_type, recipient_email, subject, status, error_text, provider_id, sent_at, last_provider_event_at, last_provider_event_type')
        .eq('booking_id', bookingId)
        .order('sent_at', { ascending: true }),
    ]);

    if (activityRes.error) return res.status(500).json({ error: 'Failed to load activity: ' + activityRes.error.message });

    // Normalise notification_log rows into the same shape as activity_log rows
    const notifEvents = (notifRes.data || []).map(n => ({
      id:          n.id,
      booking_id:  bookingId,
      event_type:  notificationEventType(n.status),
      actor_type:  n.channel,           // 'email' | 'sms' | 'push'
      actor_name:  channelLabel(n.channel),
      description: formatNotifDescription(n),
      metadata:    {
        status: n.status,
        error: n.error_text,
        notificationType: n.notification_type,
        recipientType: n.recipient_type,
        recipientEmail: n.recipient_email,
        providerId: n.provider_id,
        providerEventType: n.last_provider_event_type,
        ownerAction: notificationOwnerAction(n.status),
      },
      created_at:  n.last_provider_event_at || n.sent_at,
      _source:     'notification',
      _status:     n.status,
    }));

    // Merge and sort by timestamp
    const all = [...(activityRes.data || []), ...notifEvents]
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

    return res.status(200).json({
      activity: all,
      partial: Boolean(notifRes.error),
      warning: notifRes.error ? 'Notification history could not be loaded.' : null,
    });
  }

  if (req.method === 'POST') {
    const { bookingId, description, eventType = 'owner_action', metadata } = req.body || {};
    if (!isUuid(bookingId) || typeof description !== 'string' || !description.trim()) {
      return res.status(400).json({ error: 'Valid bookingId and description are required' });
    }
    if (description.trim().length > 2000 || !/^[a-z0-9_]{1,80}$/i.test(String(eventType || ''))) {
      return res.status(400).json({ error: 'Activity description or event type is invalid' });
    }

    const { error } = await sb.from('activity_logs').insert({
      booking_id: bookingId,
      event_type: eventType,
      actor_type: 'owner',
      actor_name: 'Owner',
      description: description.trim(),
      metadata: metadata || null,
    });

    if (error) return res.status(500).json({ error: 'Failed to log activity: ' + error.message });
    return res.status(200).json({ ok: true });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

export function formatNotifDescription(n) {
  const typeLabels = {
    booking_created:          'Booking created',
    booking_confirmed:        'Booking confirmation email',
    owner_booking_confirmation: 'Owner booking confirmation email',
    owner_booking_created_notice: 'Owner booking operations notice',
    return_visit_customer:      'Return visit confirmation email',
    booking_status_correction:  'Booking status correction email',
    dispatch_offer:           'Easer job offer',
    assignment_confirmation:  'Assignment confirmation to Easer',
    job_accepted:             'Easer confirmation notice',
    en_route:                 'Easer on-the-way notice',
    arrived:                  'Easer arrival notice',
    in_progress:              'Job-start notice',
    completion:               'Completion receipt',
    payment_receipt:          'Payment receipt',
    owner_manual_refund:      'Manual Stripe refund confirmation',
    cancellation:             'Cancellation notification',
    review_request:           'Review request',
    reminder:                 'Appointment reminder',
    easer_reminder:           'Easer appointment reminder',
    appointment_day_of:       'Day-of appointment reminder',
    payout_summary:           'Payout summary',
    reschedule_customer:      'Reschedule confirmation to customer',
    reschedule_owner:         'Reschedule alert to owner',
    reschedule_easer_reconfirmation: 'Reschedule acceptance request to Easer',
    damage_claim_reported:    'Damage report alert to owner',
    cron_alert:               'System alert',
    transactional:            'Email notification',
    // The unpaid-booking path (2026-12-04): the owner opened AAE-SWYEKDE7TW,
    // looked for the email the customer was sent, and found "payment_expired".
    payment_continuation:     'Secure payment link',
    payment_expired:          'Unpaid booking closed email',
    quote_expired:            'Quote expired email',
    booking_declined:         'Request declined email',
    booking_details_resend:   'Booking details email',
    secure_track_link:        'Tracking link',
    payment_failed_customer:  'Payment failed notice',
    unassigned_customer_notice: 'Still finding a pro notice',
    customer_message:         'Message to customer',
    owner_booking_update_customer: 'Booking update email',
    // The engagement emails (api/_engagement.js).
    customer_care_check_in:   'Care check-in email',
    customer_assemblecash_expiring: 'AssembleCash reminder email',
    customer_seasonal:        'Seasonal note email',
    customer_win_back:        'Win-back email',
    customer_engagement_test: 'Engagement test copy to owner',
  };
  const recipientLabels = {
    customer: 'customer',
    easer:    'Easer',
    owner:    'owner',
  };
  // An email is named by the subject the customer saw; a type with no name of
  // its own reads as words, never as a code (seat 15).
  const typeName = typeLabels[n.notification_type] || humanizeNotificationType(n.notification_type);
  const label = n.subject ? `${typeName} ("${n.subject}")` : typeName;
  const to    = recipientLabels[n.recipient_type] || n.recipient_type || '';
  const via   = channelLabel(n.channel);

  if (n.status === 'uncertain') return `${label} via ${via} to ${to}: delivery outcome unknown — check provider before resending`;
  if (n.status === 'deferred') return `${label} via ${via} to ${to}: waiting for a delivery or retry window; sending not confirmed`;
  if (n.status === 'cancelled') return `${label} via ${via} to ${to}: further notification delivery cancelled — ${n.error_text || 'expired or stale'}`;
  if (notificationNeedsAttention(n.status)) {
    return `${label} ${via} to ${to} ${String(n.status || 'failed').toUpperCase()} — ${n.error_text || 'follow-up required'}`;
  }
  if (n.status === 'suppressed') {
    return `${label} ${via} to ${to} suppressed — ${n.error_text || 'duplicate or delivery cap'}`;
  }
  const recipient = n.recipient_email || to;
  if (n.status === 'delivered') return `${label} delivered via ${via} to ${recipient}`;
  if (n.status === 'queued') return `${label} queued for ${recipient}`;
  if (n.status === 'provider_accepted') return `${label} accepted by the ${via} provider for ${recipient}; delivery not yet confirmed`;
  if (n.status === 'sent') return `${label} sent via ${via} to ${recipient}`;
  return `${label} ${String(n.status || 'recorded').replaceAll('_', ' ')} via ${via} to ${recipient}`;
}

export function humanizeNotificationType(type) {
  const words = String(type || 'notification').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function channelLabel(channel) {
  if (channel === 'sms') return 'SMS';
  if (channel === 'push') return 'push notification';
  return 'email';
}
