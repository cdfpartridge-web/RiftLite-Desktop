import React, { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, BookOpen, Check, ChevronRight, Copy, ExternalLink, Layers, RefreshCw, SlidersHorizontal, Trophy } from "lucide-react";
import { coachCalendarUrl, coachContactActions, type Coach, type CoachContactAction, type CoachLink } from "../shared/coachDirectory";
import { coachesInDailyOrder } from "../shared/coachOrder";
import curatedCoaches from "../shared/coaches.json";
import curatedLegendArt from "../shared/coachLegendArt.json";
import "./styles/coaches.css";

let lastDirectory: Coach[] = curatedCoaches as Coach[];
const availabilityText = { open: "Taking new players", full: "Currently full", ask: "Availability unconfirmed" };

// Art is optional. Coaches without an illustrated legend or session still use their own channel artwork.
type LegendCover = { image: string; caption: string; credit: string; position?: string };
const legendCovers: Partial<Record<string, LegendCover>> = curatedLegendArt;

// Only curated filenames reach this component. Switching back to a legend can reuse the local artwork.
const communityImages = new Map<string, Promise<string>>();
function communityImageUrl(file: string) {
  const cached = communityImages.get(file);
  if (cached) return cached;
  const loading = window.riftlite.getAssetUrl(`community/${file}`).catch(error => {
    communityImages.delete(file);
    throw error;
  });
  communityImages.set(file, loading);
  return loading;
}

function CommunityPicture({ file, className, alt = "", position }: { file: string; className: string; alt?: string; position?: string }) {
  const [image, setImage] = useState<{ file: string; url: string } | null>(null);
  useEffect(() => {
    let current = true;
    if (file) {
      communityImageUrl(file).then(url => {
        if (current) setImage({ file, url });
      }).catch(() => {});
    }
    return () => { current = false; };
  }, [file]);
  return <div className={className} aria-hidden={alt ? undefined : true}>
    {image?.file === file && image.url ? <img src={image.url} alt={alt} style={position ? { objectPosition: position } : undefined} onError={() => setImage(null)} /> : null}
  </div>;
}

function coversFor(coach: Coach, choice: string) {
  return (choice ? [choice] : coach.legends).flatMap(name => {
    const art = legendCovers[name];
    return art ? [{ name, ...art }] : [];
  }).slice(0, 3);
}

function LegendArtwork({ covers }: { covers: ReturnType<typeof coversFor> }) {
  if (!covers.length) return null;
  const gallery = covers.length > 1;
  const credit = [...new Set(covers.map(cover => cover.credit))].join(" · ");
  return <div className={`coach-legend-art${gallery ? " coach-art-gallery" : ""}`}>
    {covers.map(cover => <div className="coach-art-panel" key={cover.name}>
      <CommunityPicture file={cover.image} className="coach-cover-image" position={cover.position} />
      {gallery && <span className="coach-panel-name">{cover.name}</span>}
    </div>)}
    <span className="coach-art-credit">{gallery ? credit : <>{covers[0].caption} <span>· {credit}</span></>}</span>
  </div>;
}

function LegendChoices({ coach, choice, onChoose }: { coach: Coach; choice: string; onChoose: (name: string) => void }) {
  if (!coach.legends.length) return null;
  if (coach.legends.length === 1) return <span className="coach-single-legend"><Layers size={14} aria-hidden="true" /> {coach.legends[0]}</span>;
  return <div className="coach-legend-picker" role="group" aria-label={`Legends coached by ${coach.name}`}>
    {["", ...coach.legends].map(name => <button key={name} type="button" aria-pressed={choice === name} onClick={() => onChoose(name)}>{name || "All legends"}</button>)}
  </div>;
}

function DiscordContact({ action, primary, onCopy }: {
  action: Extract<CoachContactAction, { kind: "discord" }>; primary: boolean; onCopy: (text: string) => Promise<void>;
}) {
  const [notice, setNotice] = useState("");
  const handle = useRef<HTMLElement>(null);
  async function copyUsername() {
    try {
      await onCopy(action.username);
      setNotice("Discord username copied.");
    } catch {
      const selection = window.getSelection();
      if (handle.current && selection) {
        const range = document.createRange();
        range.selectNodeContents(handle.current);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      setNotice("Copy the username, then add them in Discord.");
    }
  }
  return <div className="coach-discord-contact">
    <button type="button" className={primary ? "coach-primary" : "coach-link"} onClick={() => void copyUsername()}
      aria-label={`${action.label} · Copy Discord username ${action.username}`}>
      <Copy size={14} aria-hidden="true" /> {action.label}
    </button>
    <code ref={handle}>{action.username}</code>
    {notice && <small role="status">{notice}</small>}
  </div>;
}

export function CoachesView({ onCopyText }: { onCopyText: (text: string) => Promise<void> }) {
  const [coaches, setCoaches] = useState(lastDirectory);
  const [loadState, setLoadState] = useState<"loading" | "store" | "fallback" | "offline">("loading");
  const [refreshIndex, setRefreshIndex] = useState(0);
  const [goal, setGoal] = useState("");
  const [legend, setLegend] = useState("");
  const [openOnly, setOpenOnly] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selectedSlug, setSelectedSlug] = useState("");
  const selected = coaches.find(person => person.slug === selectedSlug);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [profileLegend, setProfileLegend] = useState("");
  const [contactOpen, setContactOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");
  const scrollRef = useRef<HTMLElement>(null);
  const lastEntry = useRef("");
  const profileSection = useRef<"overview" | "example">("overview");
  const profileHeading = useRef<HTMLHeadingElement>(null);
  const exampleHeading = useRef<HTMLHeadingElement>(null);
  const draftField = useRef<HTMLTextAreaElement>(null);
  const goals = [...new Set(coaches.flatMap(coach => coach.goals))].sort();
  const legends = [...new Set(coaches.flatMap(coach => coach.legends))].sort();

  useEffect(() => {
    let active = true;
    setLoadState("loading");
    window.riftlite.getCoachDirectory().then(result => {
      if (!active) return;
      lastDirectory = result.coaches;
      setCoaches(result.coaches);
      setLoadState(result.source);
      setGoal(previous => result.coaches.some(person => person.goals.includes(previous)) ? previous : "");
      setLegend(previous => result.coaches.some(person => person.legends.includes(previous)) ? previous : "");
      setSelectedSlug(previous => result.coaches.some(person => person.slug === previous) ? previous : "");
    }).catch(() => { if (active) setLoadState("offline"); });
    return () => { active = false; };
  }, [refreshIndex]);

  useEffect(() => {
    if (!lastEntry.current) return;
    if (selectedSlug) {
      if (profileSection.current === "example" && exampleHeading.current) {
        exampleHeading.current.scrollIntoView({ block: "start" });
        exampleHeading.current.focus({ preventScroll: true });
      } else {
        scrollRef.current?.scrollTo({ top: 0 });
        profileHeading.current?.focus({ preventScroll: true });
      }
    } else {
      const entry = scrollRef.current?.querySelector<HTMLElement>(`[data-directory-entry="${CSS.escape(lastEntry.current)}"]`);
      (entry ?? scrollRef.current?.querySelector<HTMLButtonElement>(".coaches-filter-toggle"))?.focus();
    }
  }, [selectedSlug]);

  function directoryLegend(coach: Coach) {
    const choice = previews[coach.slug] ?? legend;
    return coach.legends.includes(choice) ? choice : "";
  }

  function filterByLegend(name: string) {
    setLegend(name);
    setPreviews({});
  }

  function openProfile(coach: Coach, section: "overview" | "example" = "overview") {
    lastEntry.current = `${coach.slug}-${section}`;
    profileSection.current = section;
    setSelectedSlug(coach.slug);
    setProfileLegend(directoryLegend(coach));
    setFeedback("");
    setContactOpen(false);
    setDraft(null);
  }

  function openLink(event: React.MouseEvent<HTMLAnchorElement>, url: string) {
    event.preventDefault();
    void window.riftlite.openExternalResource(url).catch(() => setFeedback("Couldn’t open the link in your browser. You can copy the link address and open it yourself."));
  }

  function external(link: CoachLink, primary = false) {
    return <a key={link.url} className={primary ? "coach-primary" : "coach-link"} href={link.url} onClick={event => openLink(event, link.url)}>{link.label} <ExternalLink size={14} aria-hidden="true" /></a>;
  }

  function backToList() {
    setFeedback("");
    setSelectedSlug("");
  }

  const connected = loadState === "store" || loadState === "fallback";
  function introduction(coach: Coach, choice: string) {
    return [
      `Hi ${coach.name}, I’d like to ask about ${choice ? choice + " " : ""}coaching.`,
      goal && `I’d like to work on ${goal.charAt(0).toLowerCase() + goal.slice(1)}.`,
      coach.availability === "open" ? "How do we arrange a session?" : "Are you taking players at the moment?"
    ].filter(Boolean).join(" ");
  }
  function renderContact(coach: Coach, action: CoachContactAction, preferred: boolean) {
    const primary = preferred && !(loadState === "store" && (coach.calendarEnabled || (coach.bookingProvider === "metafy" && coach.metafyCoachingUrl)));
    return action.kind === "discord"
      ? <DiscordContact key={action.username} action={action} primary={primary} onCopy={onCopyText} />
      : external(action, primary);
  }
  function preferredContact(coach: Coach, choice: string) {
    const first = connected && coachContactActions(coach, choice, introduction(coach, choice))[0];
    return first ? renderContact(coach, first, false) : null;
  }
  function calendarAction(coach: Coach, choice: string, inProfile = false) {
    if (loadState !== "store") return null;
    const takingBookings = coach.availability !== "full";
    const native = coach.bookingProvider !== "metafy" && coach.calendarEnabled && takingBookings;
    if (native) return external({ label: "See available times", url: coachCalendarUrl(coach, choice) }, inProfile);
    return <>
      {takingBookings && coach.bookingProvider === "metafy" && coach.metafyCoachingUrl && external({label: "Book on Metafy", url: coach.metafyCoachingUrl}, inProfile)}
      {inProfile && coach.calendarEnabled !== undefined && external({label: "View my bookings", url: coachCalendarUrl(coach, choice)})}
    </>;
  }
  const refresh = <button className="coaches-filter-toggle" type="button" aria-label="Refresh coaches" disabled={loadState === "loading"} onClick={() => setRefreshIndex(value => value + 1)}><RefreshCw size={15} aria-hidden="true" /> Refresh</button>;
  const feedNote = loadState === "offline" || loadState === "fallback" ? <p className="coach-feed-note" role="status">Showing saved profiles. Refresh to check the latest availability.</p> : null;
  const matches = (coach: Coach, wantedGoal: string, wantedLegend: string, taking: boolean) =>
    (!wantedGoal || coach.goals.includes(wantedGoal)) && (!wantedLegend || coach.legends.includes(wantedLegend)) && (!taking || (loadState !== "offline" && coach.availability === "open"));
  const visible = coachesInDailyOrder(coaches.filter(coach => matches(coach, goal, legend, openOnly)));
  const availability = (coach: Coach) => <span className="coach-status" data-availability={connected ? coach.availability : "ask"}>{connected ? availabilityText[coach.availability] : loadState === "loading" ? "Checking availability…" : "Availability unavailable"}</span>;
  const activeLegend = selected?.legends.includes(profileLegend) ? profileLegend : "";
  const covers = selected ? coversFor(selected, activeLegend) : [];
  const enquiry = draft ?? (selected ? introduction(selected, activeLegend) : "");
  const profileContacts = selected && connected ? coachContactActions(selected, activeLegend, enquiry) : [];
  const filterCount = Number(Boolean(goal)) + Number(Boolean(legend)) + Number(openOnly);

  return <section className="dashboard-page coaches-page" ref={scrollRef} aria-label={selected ? selected.name + " coaching profile" : "Riftbound coach directory"}>
    {!selected ? <div className="coaches-content coaches-directory">
      <div className="coaches-search">
        <div className="coaches-browserbar">
          <h2>Find a coach</h2>
          <div className="coaches-tools"><span className="coaches-count" role="status">{visible.length} {visible.length === 1 ? "coach" : "coaches"}</span>
            {refresh}
            <button className="coaches-filter-toggle" type="button" aria-expanded={filtersOpen} aria-controls="coach-filters" onClick={() => setFiltersOpen(!filtersOpen)}><SlidersHorizontal size={16} /> Filters{filterCount > 0 && <span className="coach-filter-number">{filterCount}</span>}</button>
          </div>
        </div>
        {feedNote}
        <div className="coaches-filter-controls" id="coach-filters" hidden={!filtersOpen}>
          <label>What do you want to work on?<select value={goal} onChange={event => setGoal(event.target.value)}><option value="">Any goal</option>{goals.map(value => <option key={value}>{value}</option>)}</select></label>
          <label>Your legend<select value={legend} onChange={event => filterByLegend(event.target.value)}><option value="">Any legend</option>{legends.map(value => <option key={value}>{value}</option>)}</select></label>
          <label className="coaches-check"><input type="checkbox" checked={openOnly} onChange={event => setOpenOnly(event.target.checked)} />Taking new players</label>
        </div>
      </div>
      {visible.length > 0 ? <>
        <div className="coaches-card-grid">
          {visible.map(coach => {
            const choice = directoryLegend(coach);
            const art = coversFor(coach, choice);
            const deck = coach.decks.find(item => item.url && (!choice || item.legend === choice));
            return <article className="coach-directory-card" key={coach.slug} aria-labelledby={`coach-name-${coach.slug}`}>
              <div className="coach-card-cover">
                {art.length > 0 ? <LegendArtwork covers={art} /> : <CommunityPicture file={coach.photo} className="coach-cover-image coach-cover-portrait" />}
              </div>
              <div className="coach-card-body">
                <div className="coach-card-identity">
                  <CommunityPicture className="coach-portrait" file={coach.photo} />
                  <div><h3 id={`coach-name-${coach.slug}`}>{coach.name}</h3>{availability(coach)}</div>
                </div>
                <p className="coach-card-headline">{coach.headline}</p>
                <LegendChoices coach={coach} choice={choice} onChoose={name => setPreviews(previous => ({ ...previous, [coach.slug]: name }))} />
                {coach.results[0] && <p className="coach-achievement"><Trophy size={15} aria-hidden="true" />{coach.results[0].title}</p>}
                {(coach.example.title || deck) && <div className="coach-card-resources">
                  {coach.example.title && <button type="button" className="coach-link" data-directory-entry={`${coach.slug}-example`} aria-label={`Read ${coach.name}’s coaching example`} onClick={() => openProfile(coach, "example")}><BookOpen size={15} aria-hidden="true" /> Coaching example</button>}
                  {deck && external({ label: deck.name, url: deck.url })}
                </div>}
              </div>
              <div className="coach-card-actions">
                <button type="button" className="coach-primary" data-coach-id={coach.slug} data-directory-entry={`${coach.slug}-overview`} aria-label={`View ${coach.name}’s profile`} onClick={() => openProfile(coach)}>View profile <ArrowRight size={16} aria-hidden="true" /></button>
                {calendarAction(coach, choice)}
                {preferredContact(coach, choice)}
              </div>
            </article>;
          })}
        </div>
        <p className="coach-feedback" role="status">{feedback}</p>
      </> : !coaches.length ? <div className="coach-empty"><h3>No coaches listed yet</h3></div> : <div className="coach-empty"><h3>No coach matches all your choices</h3><p>Keep the part that matters most and broaden your search.</p><div className="coach-actions">
        {legend && coaches.some(c => matches(c, goal, "", openOnly)) && <button className="secondary" onClick={() => filterByLegend("")}>Include other legends</button>}
        {goal && coaches.some(c => matches(c, "", legend, openOnly)) && <button className="secondary" onClick={() => setGoal("")}>Include other goals</button>}
        {openOnly && coaches.some(c => matches(c, goal, legend, false)) && <button className="secondary" onClick={() => setOpenOnly(false)}>Include all availability</button>}
        <button className="coach-link" onClick={() => { setGoal(""); filterByLegend(""); setOpenOnly(false); }}>Show all coaches</button>
      </div></div>}
    </div> : <div className="coaches-content">
      <div className="coaches-browserbar"><button className="coach-back" type="button" onClick={backToList}><ArrowLeft size={15} /> All coaches</button>{refresh}</div>
      {feedNote}
      <header className={`coach-hero${covers.length ? " coach-hero-illustrated" : ""}`}><LegendArtwork covers={covers} /><CommunityPicture className="coach-portrait" file={selected.photo} /><div><span className="coach-eyebrow">Riftbound coach</span>
        <h2 ref={profileHeading} tabIndex={-1}>{selected.name}</h2><p>{selected.headline}</p>
        <LegendChoices coach={selected} choice={activeLegend} onChoose={setProfileLegend} />
        <div className="coach-actions">{availability(selected)}
          {calendarAction(selected, activeLegend, true)}
          {profileContacts.map((action, index) => renderContact(selected, action, index === 0))}
          {profileContacts.length > 0 && <button type="button" className="coach-link" aria-expanded={contactOpen} aria-controls="coach-enquiry" onClick={() => { setContactOpen(!contactOpen); setFeedback(""); }}>Help me write a message</button>}
          {selected.availability === "full" && <button className="coach-link" onClick={() => { setGoal(""); filterByLegend(""); setOpenOnly(true); backToList(); }}>Find coaches taking players <ChevronRight size={15} /></button>}
        </div>
      </div></header>
      {contactOpen && profileContacts.length > 0 && <section className="coach-contact" id="coach-enquiry"><h3>Message for {selected.name}</h3>
        <label>Opening message<textarea ref={draftField} value={enquiry} rows={3} maxLength={1500} onChange={event => { setDraft(event.target.value); setFeedback(""); }} /></label>
        <div className="coach-actions"><button className="secondary" disabled={!enquiry.trim()} onClick={() => { void onCopyText(enquiry).then(() => setFeedback("Message copied.")).catch(() => { draftField.current?.select(); setFeedback("Message selected. Use your device’s Copy command."); }); }}><Copy size={14} /> Copy message</button></div>
      </section>}
      <div className="coach-profile-grid"><div className="coach-profile-column">
        <section className="coach-section"><h3>Meet {selected.name}</h3><p>{selected.bio}</p></section>
        {selected.teaching && <section className="coach-section"><h3>Coaching approach</h3><p>{selected.teaching}</p></section>}
        {selected.example?.title && <section className="coach-example"><span className="coach-eyebrow"><BookOpen size={14} /> Coaching example</span><h3 ref={exampleHeading} tabIndex={-1}>{selected.example.title}</h3><p>{selected.example.text}</p>{selected.example.url && external({ label: "View coaching example", url: selected.example.url })}</section>}
        {selected.video && <a className="coach-video" href={selected.video.url} onClick={event => openLink(event, selected.video!.url)}><CommunityPicture file={selected.video.image} className="coach-video-image" /><span><small>Watch on YouTube</small><strong>{selected.video.title}</strong></span><ExternalLink size={16} aria-hidden="true" /></a>}
      </div><div className="coach-profile-column">
        {selected.decks.length > 0 && <section className="coach-section"><h3><Layers size={18} /> Decks</h3><ul>{selected.decks.map(deck => <li key={deck.url || deck.name}>{deck.url ? external({ label: deck.name, url: deck.url }) : <strong>{deck.name}</strong>}<p>{[deck.legend, deck.note].filter(Boolean).join(" · ")}</p></li>)}</ul></section>}
        {selected.results.length > 0 && <section className="coach-section"><h3><Trophy size={18} /> Tournament results</h3><ul>{selected.results.map(result => <li key={result.title}>{result.url ? external({ label: result.title, url: result.url }) : <strong>{result.title}</strong>}{result.detail && <p>{result.detail}</p>}</li>)}</ul></section>}
        {selected.metafyGuidesUrl && <section className="coach-section"><h3><BookOpen size={18} /> Coaching guides</h3>{external({label: "Guides on Metafy", url: selected.metafyGuidesUrl})}</section>}
        {selected.links.length > 0 && <section className="coach-section"><h3>Find {selected.name} online</h3><div className="coach-actions">{selected.links.map(link => external(link))}</div></section>}
      </div></div>
      <p className="coach-feedback" role="status">{feedback && <>{feedback === "Message copied." && <Check size={15} />}{feedback}</>}</p>
    </div>}
  </section>;
}
