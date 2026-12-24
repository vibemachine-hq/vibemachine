import { Fragment } from 'react';

/** A secret's whole name, breaking after an underscore where it does not fit (VM-2782, VM-2862). */
export function SecretName({ name }: { name: string }) {
  return name.split(/(?<=_)/).map((part, i) => (
    <Fragment key={i}>
      {i ? <wbr /> : null}
      {part}
    </Fragment>
  ));
}
