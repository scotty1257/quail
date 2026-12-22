import type { ReactNode } from 'react';
import { type PlaceDetails, telLink } from '../../../src/interaction/placedetails';
import { hoursText } from '../hours';

/** A website as its host, which is what tells one site from another: "heartroasters.com". */
const hostOf = (url: string) => new URL(url).host.replace(/^www\./, '');

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The hours line; when the days differ it opens to the whole week. */
function Hours({ text, at }: { text: string; at: Parameters<typeof hoursText>[1] }): ReactNode {
  const { line, week } = hoursText(text, at);
  if (!week) return <div>{line}</div>;
  return (
    <details className="place-hours">
      <summary>{line}</summary>
      <dl className="place-week">
        {week.map(({ days, hours }) => [<dt key={`${days}-days`}>{days}</dt>, <dd key={days}>{hours}</dd>])}
      </dl>
    </details>
  );
}

/**
 * What a search knows about one place, under its name in the map's list: its kind and address, its hours, and its
 * phone and website. A line with nothing to say is left out. The text is anyone's (OpenStreetMap), so only a number
 * telLink can read and an address readPlaceDetails let through are links.
 */
export function PlaceFacts({
  name,
  details,
  hours,
}: {
  /** The place's name, for the names of its links. */
  name: string;
  details: PlaceDetails;
  /** The day, clock and place the hours are said for. */
  hours: Parameters<typeof hoursText>[1];
}): ReactNode {
  const about = [details.kind && capital(details.kind), details.address].filter(Boolean).join(' · ');
  const tel = details.phone && telLink(details.phone);
  return (
    <div className="place-facts">
      {about && <div>{about}</div>}
      {details.hours && <Hours text={details.hours} at={hours} />}
      {(details.phone || details.website) && (
        <div className="place-contact">
          {tel ? (
            <a className="page-link" href={tel} aria-label={`Call ${name}, ${details.phone}`}>
              {details.phone}
            </a>
          ) : (
            details.phone && <span>{details.phone}</span>
          )}
          {details.website && (
            <a
              className="page-link"
              href={details.website}
              target="_blank"
              rel="noreferrer noopener"
              aria-label={`${hostOf(details.website)}, ${name}'s website`}
            >
              {hostOf(details.website)}
            </a>
          )}
        </div>
      )}
    </div>
  );
}
