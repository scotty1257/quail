import type { ReactNode } from 'react';
import type { PageCard } from '../../../src/interaction/card';
import { type PageView, pageView } from '../cards';
import { CardFrame, CardHead, type CardSlot, LIST_ROLE } from './CardFrame';

/** One page: its title, which opens it, what it is about, and its site, length and date. */
function PageRow({ page }: { page: PageView }): ReactNode {
  return (
    <>
      <span className="card-page-title">
        {page.url ? (
          <a className="page-link" href={page.url} target="_blank" rel="noreferrer noopener">
            {page.title}
          </a>
        ) : (
          page.title
        )}
      </span>
      {page.description && <span className="card-page-about">{page.description}</span>}
      <span className="card-page-facts">
        {page.facts.map((fact, i) => (
          <span key={i}>{fact}</span>
        ))}
      </span>
    </>
  );
}

/** The page a turn read, or all of them as rows of one card. The page draws no picture from a site it names. */
export function PageCardView({
  pages,
  slot,
  locale,
}: {
  pages: PageCard[];
  slot: CardSlot;
  locale?: string;
}): ReactNode {
  const views = pages.map((page) => pageView(page, locale));
  if (views.length === 1) {
    return (
      <CardFrame name="Page read" slot={slot}>
        <div className="card-page">
          <PageRow page={views[0]} />
        </div>
      </CardFrame>
    );
  }
  const title = `Read ${views.length} pages`;
  return (
    <CardFrame name={title} slot={slot}>
      <CardHead title={title} />
      <ul className="card-pages" role={LIST_ROLE}>
        {views.map((page, i) => (
          <li key={i} className="card-page">
            <PageRow page={page} />
          </li>
        ))}
      </ul>
    </CardFrame>
  );
}
