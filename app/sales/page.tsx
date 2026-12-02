import { DemoBanner } from "@/components/DemoBanner";
import { Topbar } from "@/components/Topbar";
import { getProjectsData } from "@/lib/data";
import { SalesPipeline } from "./SalesPipeline";
import { SalesProspects } from "./SalesProspects";

export const dynamic = "force-dynamic";

export default async function SalesPage() {
  const data = await getProjectsData();
  return <div className="page-wrap">
    <DemoBanner source={data.source} />
    <Topbar title="Sales Pipeline" subtitle="Track opportunities across Sky Mountain Cloud, Plenty of Plants, and Sky Mountain Graphics." />
    <SalesPipeline projects={data.projects.map(({ id, name }) => ({ id, name }))} authRequired={process.env.NODE_ENV !== "production" && Boolean(process.env.COMPANYOS_ADMIN_TOKEN)} />
    <SalesProspects />
  </div>;
}
