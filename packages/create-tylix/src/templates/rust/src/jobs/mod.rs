//! Background jobs: work that shouldn't make a request wait (emails,
//! exports, webhooks). `tylix queue:work` runs them. Queue one from a
//! route:
//!
//! ```ignore
//! tylix::queue::dispatch(ctx.db()?, "SendInvoice", json!({ "invoiceId": 7 }), Delay::none()).await?;
//! ```
//!
//! `tylix make:job SendInvoice` adds one here.

mod send_welcome_email;

use tylix::queue::Jobs;

pub fn all(q: &mut Jobs) {
    q.job("SendWelcomeEmail", send_welcome_email::handle);
}
