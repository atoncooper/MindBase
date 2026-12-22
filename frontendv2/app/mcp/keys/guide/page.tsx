import Link from "next/link";
import { ArrowLeft, ArrowRight, ChevronDown, ShieldCheck } from "lucide-react";
import { NavBar } from "@/components/nav-bar";
import { ConnectionDetails } from "@/components/mcp-keys/connection";

export const metadata = { title: "个人密钥接入指南 · MindBase" };

const steps = [
    ["create", "创建个人密钥"],
    ["connect", "配置客户端"],
    ["verify", "验证连接"],
    ["help", "常见问题"],
] as const;

const questions = [
    ["其他设备连接 localhost 失败怎么办？", "localhost 指向运行客户端的设备。远程客户端需要能访问 MindBase 的 HTTPS 域名，并信任该站点的证书。请用这个域名打开本页，再复制服务地址。"],
    ["收到 401 或 403 怎么办？", "401 时检查密钥是否完整、已过期或被撤销，并确认没有重复添加 Bearer。浏览器客户端收到 403 时，请管理员检查服务器是否允许该客户端的来源域名。"],
    ["已连接但看不到需要的工具？", "在密钥列表展开「查看工具权限」，检查是否勾选了所需工具。编辑保存后等待约 15 秒，再刷新客户端的工具列表。"],
    ["找不到原密钥，或者需要更换密钥？", "密钥明文只显示一次。点击「轮换」生成新密钥，在默认 5 分钟的宽限期内更新客户端。如果怀疑密钥已泄露，请立即撤销并创建新密钥。撤销不可恢复，默认最多约 15 秒后生效。"],
    ["客户端提示服务不可用（503）怎么办？", "稍后再试。如果问题持续，请管理员检查个人密钥功能是否启用，以及 MCP 服务能否连接密钥校验服务。"],
];

export default function KeyGuidePage() {
    return (
        <>
            <NavBar />
            <main className="min-h-[calc(100dvh-3rem)] bg-[#f8f9fa] text-[#1c2b40]">
                <div className="mx-auto max-w-[1040px] px-5 py-7 sm:px-8 sm:py-10">
                    <Link href="/mcp/keys" className="inline-flex items-center gap-2 text-[13px] font-medium text-[#0b57d0] hover:underline">
                        <ArrowLeft size={16} />返回我的访问密钥
                    </Link>
                    <h1 className="mt-6 text-[26px] font-semibold tracking-tight sm:text-[30px]">个人密钥接入指南</h1>
                    <p className="mt-2 text-sm leading-6 text-[#53647a]">将 MindBase 添加到支持远程 MCP 的客户端。下面以读取笔记为例，完成一次只读连接。</p>
                    <div className="mt-8 grid items-start gap-6 border-t border-[#dbe2ec] pt-7 md:grid-cols-[180px_minmax(0,1fr)] md:gap-12">
                        <nav aria-label="指南目录" className="flex flex-wrap gap-x-5 gap-y-3 text-[13px] md:sticky md:top-20 md:flex-col md:gap-5">
                            {steps.map(([id, name], i) => (
                                <a key={id} href={"#" + id} className="flex items-center gap-2 text-[#475b73] hover:text-[#0b57d0] hover:underline">
                                    <span className="font-mono text-xs text-[#6481a6]">0{i + 1}</span>{name}
                                </a>
                            ))}
                        </nav>
                        <article className="min-w-0 space-y-8 text-[14px] leading-7 text-[#43546a] [&_h2]:mb-3 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:text-[#19283d] [&_section]:scroll-mt-20">
                            <section id="create">
                                <h2>创建个人密钥</h2>
                                <p>在「我的访问密钥」中点击创建按钮，用客户端名称命名，例如「桌面笔记助手」。只勾选「列出笔记」和「读取笔记」，选择 30、60、90、120 天或永不过期。有效期从保存时开始计算，编辑权限时可保留原到期时间。</p>
                                <p className="mt-2">创建后立即复制完整密钥，保存在密码管理器或客户端的凭据栏中。关闭弹窗后只能看到前缀。</p>
                                <Link href="/mcp/keys" className="mt-3 inline-flex items-center gap-1.5 font-medium text-[#0b57d0] hover:underline">
                                    前往密钥管理 <ArrowRight size={15} />
                                </Link>
                            </section>
                            <section id="connect" className="border-t border-[#dbe2ec] pt-7">
                                <h2>配置客户端</h2>
                                <p>在第三方客户端中添加远程 MCP 服务，名称填写 MindBase，传输方式选择 <strong>Streamable HTTP</strong>，将下方地址粘贴到服务器 URL 栏。</p>
                                <ConnectionDetails />
                                <p className="mt-5 font-semibold text-[#19283d]">根据客户端提供的输入框，任选一种鉴权方式。</p>
                                <dl className="mt-3 divide-y divide-[#e2e8f0] rounded-[12px] border border-[#dce2eb] bg-white px-4">
                                    <div className="grid gap-1 py-4 sm:grid-cols-[135px_1fr]">
                                        <dt className="font-medium text-[#19283d]">Bearer Token</dt>
                                        <dd>只粘贴以 <code>mcm_</code> 开头的完整密钥，客户端会自动添加 Bearer 前缀。</dd>
                                    </div>
                                    <div className="grid gap-1 py-4 sm:grid-cols-[135px_1fr]">
                                        <dt className="font-medium text-[#19283d]">自定义请求头</dt>
                                        <dd>名称填 <code>Authorization</code>，值按下方格式填写。用实际密钥替换占位符，保留中间的空格。
                                            <code className="mt-2 block select-all break-all rounded-md bg-[#eef4ff] px-3 py-2 text-[13px] text-[#174ea6]">Bearer &lt;个人密钥&gt;</code>
                                        </dd>
                                    </div>
                                </dl>
                            </section>
                            <section id="verify" className="border-t border-[#dbe2ec] pt-7">
                                <h2>验证连接</h2>
                                <p>保存配置后点击客户端的连接或刷新工具按钮。按上面的只读示例授权后，工具列表应包含 <code>list_notes</code> 和 <code>get_note</code>。</p>
                                <blockquote className="my-4 border-l-[3px] border-[#5086df] bg-[#edf3fd] px-5 py-3 text-[#233f69]">请用 MindBase 列出我的笔记标题，不要修改任何内容。</blockquote>
                                <p>能看到笔记标题，或收到空列表，就说明读取请求已成功。个人密钥固定使用你的账号，无需填写用户 ID。</p>
                            </section>
                            <section id="help" className="border-t border-[#dbe2ec] pt-7">
                                <h2>常见问题</h2>
                                {questions.map(([question, answer]) => (
                                    <details key={question} className="group border-b border-[#e0e6ee]">
                                        <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 font-medium text-[#243852] hover:text-[#0b57d0]">
                                            {question}<ChevronDown size={16} className="shrink-0 group-open:rotate-180" />
                                        </summary>
                                        <p className="pb-4">{answer}</p>
                                    </details>
                                ))}
                            </section>
                            <div className="flex flex-wrap items-center justify-between gap-3 pb-10">
                                <span className="inline-flex items-center gap-2 text-[13px]"><ShieldCheck size={17} />每个客户端使用独立密钥，方便单独撤销。</span>
                                <Link href="/mcp/keys" className="rounded-lg bg-[#0b57d0] px-4 py-2 text-[13px] font-medium text-white hover:bg-[#084bb6]">管理访问密钥</Link>
                            </div>
                        </article>
                    </div>
                </div>
            </main>
        </>
    );
}
