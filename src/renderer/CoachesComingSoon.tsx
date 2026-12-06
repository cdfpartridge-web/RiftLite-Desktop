import React, { useState } from "react";
import { Mail } from "lucide-react";
import "./styles/coaches.css";

const coachingEmail = "BMUCasts@gmail.com";
const contactUrl = `mailto:${coachingEmail}`;

export function CoachesComingSoon() {
  const [mailFailed, setMailFailed] = useState(false);

  async function openEmail(event: React.MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    setMailFailed(false);
    try {
      await window.riftlite.openExternalResource(contactUrl);
    } catch {
      setMailFailed(true);
    }
  }

  return (
    <section className="dashboard-page coaches-coming-soon" aria-labelledby="coaches-coming-soon-title">
      <div className="coaches-coming-soon-card">
        <h2 id="coaches-coming-soon-title">Coming soon</h2>
        <p>We’re putting together a Riftbound coach directory. If you’d like to be considered as a RiftLite coach, drop us an email.</p>
        <a className="coaches-email-link" href={contactUrl} onClick={openEmail}>
          <Mail aria-hidden="true" size={18} /> {coachingEmail}
        </a>
        {mailFailed && <p role="status">Your email app couldn’t open. Copy the address above into a new email.</p>}
      </div>
    </section>
  );
}
