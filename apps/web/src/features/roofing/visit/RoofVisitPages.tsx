/**
 * The salesperson's site visit on an iPad, full screen without the app's navigation: check the
 * estimate and set the price (RoofVisitPage), sign together (RoofSignPage), and signed
 * (RoofSignedPage). The routes load this one module for all three.
 *
 * A business that hasn't installed Roofing gets the estimate as the quote it is, the same as its
 * project page does: these pages still open by their address.
 */
import type { ComponentType } from "react";
import { Navigate, useParams } from "react-router-dom";
import { useSession } from "@/lib/session";
import { isRoofingCompany } from "../data";
import { RoofSignedPage as SignedPage } from "./SignedPage";
import { RoofSignPage as SignPage } from "./SignPage";
import { RoofVisitPage as VisitPage } from "./VisitPage";

function installedOnly(Page: ComponentType) {
  return function RoofingPage() {
    const session = useSession();
    const { id = "" } = useParams();
    return isRoofingCompany(session.company) ? <Page /> : <Navigate to={`/quotes/${id}`} replace />;
  };
}

export const RoofVisitPage = installedOnly(VisitPage);
export const RoofSignPage = installedOnly(SignPage);
export const RoofSignedPage = installedOnly(SignedPage);
