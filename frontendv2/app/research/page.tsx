"use client";

import { NavBar } from "@/components/nav-bar";
import { ResearchView } from "@/components/research/research-view";

/**
 * 科研工作台页面：与其它导航页一致保留顶部 NavBar，
 * 视图在下方铺开（左项目列表 + 右详情/四 Tab）。
 */
export default function ResearchPage() {
    return (
        <>
            <NavBar />
            <main className="flex h-[calc(100dvh-3rem)] min-h-0 flex-1 flex-col overflow-hidden">
                <ResearchView />
            </main>
        </>
    );
}
