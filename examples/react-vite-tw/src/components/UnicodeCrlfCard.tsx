export function UnicodeCrlfCard() {
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6 shadow-md">
      {/* preserve outer bytes */}
      <h3 className="text-lg font-semibold text-white">中文排版与锚点验证 🚀✨</h3>
      <p className="mt-2 text-sm leading-relaxed text-slate-300">
        UTF-16 代理对与多字节文本局部写回校验：修改标题或说明时，外部注释与 CRLF 换行字节必须零漂移 🚀✨
      </p>
      {/* preserve outer bytes */}
    </section>
  );
}
