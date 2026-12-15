import { Plan } from "../../Config/planLimits";

export interface User {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  password: string;
  plan?: Plan;
  planOverride?: Plan;
  planExpiry?: string;
  stripeCustomerId?: string;
  stripeCustomerIds?: string[];  // every Stripe customer this user has checked out as
  stripeSubscriptionId?: string;
  teamId?: string;          // set when user owns or is a member of a team
}
