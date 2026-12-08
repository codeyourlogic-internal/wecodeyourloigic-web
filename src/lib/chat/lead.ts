export const LEAD_STATUSES = ["NEW", "QUALIFIED", "CONTACTED", "CONVERTED"] as const;

export type LeadStatus = (typeof LEAD_STATUSES)[number];

/**
 * Details a visitor can provide.
 * The current chat form collects name, email, an optional phone, and one project
 * requirement. `projectDescription` is reserved for a later, longer note.
 */
export type LeadDraft = {
  name: string;
  email: string;
  phone?: string;
  requirement: string;
  projectDescription?: string;
};

/** A draft plus its place in the proposed workflow. */
export type LeadRecord = LeadDraft & {
  status: LeadStatus;
};
