/**
 * The model catalog the pickers offer (VM-2218): the maintained one, plus the provider's new models inside a
 * `ModelCatalogProvider`.
 */
import { MODEL_CATALOG, type CatalogModel } from '@vibem/shared';
import { createContext, useContext } from 'react';

export const ModelCatalogContext = createContext<readonly CatalogModel[]>(MODEL_CATALOG);

export const useModelCatalog = (): readonly CatalogModel[] => useContext(ModelCatalogContext);
