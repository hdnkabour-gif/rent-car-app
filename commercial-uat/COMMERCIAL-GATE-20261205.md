# Fleetora — commercial acceptance decision, 2026-12-05

Decision: **NO-GO for final commercial handover**. This is an evidence gate, not a claim that every partial item is defective.

Application base: a7d05d65d86ea9ca3c74ed626213a7a21b82fc57. Only synthetic UAT harness/evidence changed. Existing successful checks were not rerun. JSONL PASS counts are subchecks, not completed UAT scenarios. Historical fixture/environment failures are retained and explained.

| ID | السيناريو | المتطلبات | الخطوات | المتوقع | الخطورة | الحالة | الدليل |
|---|---|---|---|---|---|---|---|
| RC-UAT-01 | دخول وأدوار | manager وموظف TEST إن توفر | ادخل وحاول فتح شاشة أو API غير مصرح | رفض الوصول؛ جلسة آمنة؛ صلاحيات وفق الدور الفعلي | P0 | PASS | RC01 anonymous401/employee403/self-escalation403/manager200; exact-base auth.test proves HttpOnly/SameSite Strict hashed token, revocation, expiry and idle timeout; CI 46768580979 |
| RC-UAT-02 | ملف سيارة | سيارة ولوحة وهمية | سجل سيارة وتحقق من الحالة والبحث | سجل فريد؛ لا تكرار لوحة غير مقصود | P1 | PARTIAL | RC02 إنشاء ولوحة مكررة409؛ بحث الواجهة باقٍ |
| RC-UAT-03 | حجز عادي | سيارة متاحة؛ 3 أيام ×300 | أنشئ حجزاً لعميل وهمي | إجمالي 900 وفق السياسة؛ حالة السيارة/الحجز صحيحة | P1 | PASS | RC03 حجز3×300=900 |
| RC-UAT-04 | حجز متداخل | حجز قائم | حاول حجز نفس السيارة في نفس الفترة بجلستين | منع تداخل غير مصرح؛ دون حجز جزئي | P0 | PASS | RC04 تزامن201/409 وحجز واحد |
| RC-UAT-05 | إلغاء الحجز | حجز قبل التسليم، عربون وهمي إن توفر | ألغِ وراجع التوفر والرصيد | تحرير التوفر وفق السياسة؛ التسوية موثقة لا حذف صامت | P1 | PARTIAL | RC05 إلغاء بلا عربون مثبت؛ العربون وتوفر السيارة باقيان |
| RC-UAT-06 | العقد والتسليم | حجز مؤكد؛ وثائق وهمية؛ عداد 10000 | أنشئ عقداً، سجل الحالة/الوقود/العداد والتسليم | مرجع فريد؛ حالة مؤجرة؛ توثيق الحالة حسب الوظائف المتاحة | P1 | PARTIAL | RC06 تسليم10000/وقود8، مرجع فريد، rented، تكرار409؛ PDF اصطناعي مولّد ورقم التسجيل مطابق؛ الصور والمراجعة البصرية للـPDF باقيان |
| RC-UAT-07 | رخصة أقل من سنة | رخصة اصطناعية عمرها 6 أشهر | ابدأ العقد؛ راجع تحذير المدير | تحذير واضح وقرار مدير موثق؛ VERIFY التنفيذ | P1 | PARTIAL | RC07 تحذير الرخصة مثبت؛ قرار المدير الموثق باقٍ |
| RC-UAT-08 | دعوة العميل/OCR | TEST مع OCR مصرح؛ وثيقة اصطناعية فقط | رابط ورمز مؤقت؛ رفع صورة، تصحيح نتيجة ضعيفة | الرمز مؤقت ومحدود؛ لا اعتماد دون مراجعة؛ لا إرسال حقيقي | P0 | PARTIAL | RC08 consent400/upload201/employee403/localOCR503؛ الاستدلال والمراجعة غير مكتملين |
| RC-UAT-09 | دعوة منتهية/مكررة | رمز TEST منتهٍ أو مستعمل | حاول الوصول وإعادة الاستخدام | رفض آمن؛ لا كشف بيانات عميل آخر | P0 | PASS | RC09 JSONL accepted-link replay410 and expired-link410; exact-base CI rejects invalid guesses, locks after five, revocation/expiry, guest private-file401 and repeated attach409; CI 46768580979 |
| RC-UAT-10 | دفع جزئي | عقد 900 | سجل 300 ثم 600 | متبقي 600 ثم صفر؛ إيصالات فريدة؛ لا تكرار | P0 | PARTIAL | RC10 قبض300/600 مستقلان مثبتان؛ مرشح 4bff97f فشل replay (201+201، قبض600 بدل300)، Issue46؛ الكود المعني مطابق للأصل، مانع P0 |
| RC-UAT-11 | الضمان | عقد 900؛ ضمان 2000 | سجل الضمان ثم راجع الإيراد والتزام الرد | فصل الضمان عن دخل الكراء؛ تحقق نوع الضمان وسياسة الشركة | P0 | PARTIAL | RC11 ضمان2000 منفصل عن المدفوع900؛ سياسة الشركة باقية |
| RC-UAT-12 | العودة العادية | عقد مكتمل، عداد 10000 | أرجع عند الموعد، سجل 10300 وحالة السيارة | تسوية صحيحة؛ فرق 300km؛ توفر بعد إجراءات الفحص المعتمدة | P1 | PASS | RC12 normal-return فرق300km، إجمالي900، inspection_pending |
| RC-UAT-13 | تأخير العودة | عودة بعد الموعد | اختر المدير ساعة/نصف يوم/يوم حسب السياسة | لا رسوم تلقائية غير معتمدة؛ مبلغ وسبب وأثر تدقيق | P0 | PARTIAL | RC13 ساعة بقرار مدير ورفض موظف؛ نصف يوم/يوم والتدقيق باقيان |
| RC-UAT-14 | ضرر أو خصم | ضمان 2000؛ ضرر وهمي 300 | اعتمد خصماً ثم رد الباقي وفق السياسة | رد 1700؛ سبب ودليل؛ لا خصم بدون إذن | P0 | PARTIAL | RC14 خصم300 ورد1700؛ رفض خصم غير مصرح/الدليل باقيان |
| RC-UAT-15 | استرداد/اتجاه التحويل | قبض 900 ثم رد مصرح 300 | نفذ الاسترداد مرة ثم حاول تكراره | صافي 600؛ حركة عكسية صحيحة؛ لا رد مضاعف | P0 | PASS | RC15 actual 900→600 and repeated refund rejected; exact-base CI transfer direction −1, reversal +1, signedCash0; concurrent refund one201/one409; run 46768580979 |
| RC-UAT-16 | رد أكبر من المستحق | رصيد قابل للرد 300 | حاول رد 400 أو تعديل عقد من دور غير مصرح | رفض؛ السجل والنقد دون تغيير | P0 | PASS | RC16 استحقاق300، طلب400 مرفوض409، موظف403، دون تغيير |
| RC-UAT-17 | إغلاق الصندوق | افتتاح 200، قبض 900، رد 300، دون ضمان نقدي | عد 800 وأغلق؛ افحص الفروقات | متوقع 800؛ الفروقات موثقة؛ منع تعديل خفي | P0 | BLOCKED | RC17 المطابقة الحالية ناجحة؛ افتتاح200 غير مدعوم بنقطة API متحققة؛ اعتماد السياسة تم؛ تنفيذ Draft PR #45 واختباراته قيد المراجعة |
| RC-UAT-18 | وثائق خاصة | عقد/صورة وهمية لعميل A | حاول فتح الملف بدون جلسة أو من سياق غير مصرح | منع الوصول؛ لا تسريب عبر رابط أو export | P0 | PASS | RC18 وثائق401/404/200 مع no-store |
| RC-UAT-19 | حالة صيانة وتوفر | سيارة TEST غير متاحة للصيانة إن وجدت | حاول الحجز وتغيير الحالة من دور غير مصرح | لا حجز سيارة غير متاحة؛ VERIFY وجود الوظيفة | P1 | FAIL | RC19 اختلاف معيار القبول: الحجز مسموح بتحذير أثناء الصيانة والتسليم مرفوض409؛ السياسة الجديدة معتمدة؛ موافقة المدير مطلوبة، Draft PR #45 قيد المراجعة |
| RC-UAT-20 | تصدير وتسوية | عقود ودفعات وردود TEST | قارن كشف العقد والصندوق والتصدير إن توفر | تطابق الإجماليات؛ لا تسرب وثائق؛ VERIFY الصيغ | P1 | PARTIAL | RC20 CSV والتقارير مطابقان:600 كراء+300 محتفظ=900؛ بقية صلاحيات التصدير باقية |
| RC-UAT-21 | استرجاع خارجي | أرشيف حديث مشفر من بيئة مصرح بها | Astra يسترجع DB+uploads في هدف معزول ويطابق البيانات | أثر استرجاع حقيقي، أرصدة وملفات سليمة؛ Moto ليس R2 فعلياً | P0 | BLOCKED | الأرشيف موجود ومتحقق البصمة؛ المفتاح الأصلي غير متاح بقناة آمنة |
| RC-UAT-22 | تجربة مدير وعميل | PC وهاتف؛ FR/AR/EN حسب المتاح | حجز/عقد/رجوع؛ دعوة عميل إذا كانت مفعلة | لا تداخل، رسائل مفهومة، fallback يدوي؛ VERIFY اللغات وOCR | P2 | PARTIAL | 3 PASS UI FR1440/FR390/AR390؛ تنقل 7 صفحات FR/AR ناجح، توليد PDF ناجح؛ إدخال النماذج ودورة العميل والمراجعة البصرية باقية |

## Release blockers

Original encrypted archives remain locally available and previously hash-verified. Real decryption/restore has NOT been performed: original secret material is not available through a secure execution channel. Never rotate keys, upload them or archives to GitHub, or claim a synthetic restore as the real restore.

Desktop/mobile business forms, printed documents and remaining role/audit criteria require completion. No production, OCR, Worker, merge or deployment changes were made. Final owner approval remains mandatory.

Maintenance booking differs from the written acceptance criterion: reservation is permitted with a warning, handover is blocked. Owner decision recorded 2026-12-05. Draft PR #45 implements manager approval for future maintenance reservations and independent opening float. These are not deployed or accepted at the frozen application base; do not relabel RC17/RC19 until review and tests of the changed candidate. Preserve the original baseline classifications.

## Next checkpoint

Complete pending browser runs, record new evidence only, resolve secure key access, run existing restore tooling in isolated PostgreSQL18.7, reconcile original balances/files, then close the partial UAT criteria before requesting release approval.

## Checkpoint 35 — new targeted UI evidence
Run 47531864353 job 145710623493 at 705830eb155f93e75c51a8ebf52b1dac917228fb: SUCCESS. 1 additional technical PASS record(s), not completed UAT scenarios. Source evidence: commercial-uat/evidence/ui-run-47531864353.jsonl. No production or release changes. Real restore still blocked. Verdict remains NO-GO.

## Reconciled existing evidence — checkpoint 40
Exact original CI run [46768580979](https://github.com/hdnkabour-gif/rent-car-app/actions/runs/46768580979) at a7d05d65d86ea9ca3c74ed626213a7a21b82fc57, job 143075793023, SUCCESS, inspected test source and named passing log records; no tests repeated. Promoted RC-UAT-15 based on combined already-executed UAT and exact-base CI. This is evidence reconciliation, not new execution. Remaining items not promoted. Commercial verdict remains NO-GO.

## Independent audit checkpoint 46 — 2026-12-05
P0 RC10 exact candidate replay FAIL: run47548674954, audit-only 4fcff08, contract900, same300 receipt POST201+201, n2/600 instead of n1/300. contracts.ts unchanged from frozen RC; defect is proven on candidate, source-equivalent baseline affected; keep baseline PARTIAL row and explicit blocking finding until fix, no candidate promotion. Issue46 https://github.com/hdnkabour-gif/rent-car-app/issues/46. RC20 full reconciliation and same reports.read guard confirmed, direct denied export test remains. Two navigation PASS lines from run47523345990 job145684304751 archived now (were previously log-only).
Owner's established clean-start policy: no required migration of trial data; original archive restore remains untested, not falsely passed. New final CLIENT configured encrypted offsite backup/isolated restore required before real data. No production/merge/deploy. NO-GO.
