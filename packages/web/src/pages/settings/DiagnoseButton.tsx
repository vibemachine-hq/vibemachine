/**
 * "Diagnose with controller" (SPEC §17.37, task VM-30): sends the global controller a brief about a failing check, a
 * node, a run or a job (`POST /diagnose`) and opens its chat, where it explains the cause and proposes a fix plan
 * that the owner approves.
 */
import { useMutation } from '@tanstack/react-query';
import type { DiagnoseRequest, DiagnoseResult } from '@vibem/shared';
import { Stethoscope } from 'lucide-react';
import { useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { Button } from '../controls.js';

export function DiagnoseButton({
  subject,
  compact = false,
}: {
  subject: Omit<DiagnoseRequest, 'note'>;
  /** Short label ("Diagnose") for rows of checks. */
  compact?: boolean;
}) {
  const navigate = useNavigate();
  const diagnose = useMutation({
    mutationFn: () => api.ops.diagnose({ body: subject }) as Promise<DiagnoseResult>,
    onSuccess: () => void navigate('/controller'),
  });
  return (
    <span className="inline-flex min-w-0 flex-col items-start gap-1">
      <Button
        onClick={() => diagnose.mutate()}
        disabled={diagnose.isPending}
        title="Ask the global controller to find the cause and propose a fix (you approve every fix)"
      >
        <Stethoscope size={14} aria-hidden="true" />
        {diagnose.isPending ? 'Sending…' : compact ? 'Diagnose' : 'Diagnose with controller'}
      </Button>
      {diagnose.error ? (
        <span role="alert" className="text-[12px] text-red [overflow-wrap:anywhere]">
          {errorMessage(diagnose.error)}
        </span>
      ) : null}
    </span>
  );
}
