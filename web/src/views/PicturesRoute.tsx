import type { ReactNode } from 'react';
import type { Connection } from '../connection';
import type { PicturesStore } from '../pictures';
import type { Route } from '../router';
import { usePicturesOffered } from '../usepictures';
import type { PasteBridge } from './PictureAsk';
import { PicturesPage } from './Pictures';
import { Loading, NoPage, Page } from './page';

/**
 * The Pictures page at its address: there in the Mac app where pictures are drawn, and nowhere else. `store` is the
 * app's; a page in a browser has none.
 */
export function PicturesRoute({
  store,
  connection,
  route,
  bridge,
}: {
  store?: PicturesStore;
  connection: Pick<Connection, 'onState' | 'offers' | 'engineVersion'>;
  route: Extract<Route, { page: 'pictures' }>;
  bridge?: PasteBridge;
}): ReactNode {
  const isDrawnHere = usePicturesOffered(connection);
  if (!store || isDrawnHere === false) return <NoPage />;
  // Opened by its address, before the engine has said what it offers.
  if (isDrawnHere === undefined)
    return (
      <Page title="Pictures" page="pictures" width="wide">
        <Loading text="Loading pictures…" />
      </Page>
    );
  return <PicturesPage store={store} show={route.show} edit={route.edit} bridge={bridge} />;
}
