# Sound Drive · 模拟声浪

此分支只提供一个车机应用「模拟声浪」。Sound Drive Audio 是它依赖的后台音频服务，请一并保留。

在 MGU Store 的 Settings → Add source 中输入 `4utumnW1nd/sound-drive`，选择 `zh-cn` 分支。查看[中文安装与构建说明](README.zh-CN.md)。

请停车后设置音量，确保能听到车辆提示音和周围环境声音。本项目为非官方项目，与 BMW AG 无隶属关系。

## Sound Drive

Sound Drive erzeugt live einen Motorsound und spielt ihn über die Fahrzeuglautsprecher ab – ähnlich wie BMWs eigenes
„Active Sound Design“, aber mit wählbarem Charakter. Grundlage sind die echten Fahrzeugdaten: Drehzahl, Motormoment
(Last) und Geschwindigkeit. Gibst du Gas, wird der Sound voller; beim Gleiten bleibt er dezent im Hintergrund, im Schub
blubbert er leise aus.

- **Klingt wie im Innenraum, nicht wie ein Synthesizer.** Jeder Zylinder erzeugt pro Zündung einen Abgas-Druckimpuls
  (echte Zündfolge), der durch eine nachgebildete Auspuffanlage läuft: Krümmer, Hauptrohr, Schalldämpfer. Dazu kommt
  Körperschall über Motorlager und Karosserie, und die Karosserie dämpft die Höhen.
- **Laut, wo ein Motor laut ist.** Eine Pegelkarte gibt die Lautstärke aus Drehzahl, Last und Schub vor: Leerlauf und
  Rollen leise, Teillast zurückhaltend, Vollgas oben deutlich lauter, Schub leiser als Last.
- **Mischt sich in die CarPlay-Musik.** Läuft Musik über CarPlay oder Android Auto, kommt der Motorsound direkt in die
  Musik: nichts wird abgesenkt, nichts pausiert, der Lautstärkeknopf gehört der Musik.
- **Folgt dem Fahrmodus:** Eco Pro dezent und dumpfer, Comfort normal, Sport lauter und offener, Sport+ noch etwas mehr.
- **Lauter bei hohem Tempo** (ab 50 km/h, bei 130 km/h +2, +4 oder +6 dB) gegen Wind- und Abrollgeräusche.
- **Startsound** beim Motorstart, passend zum Profil (abschaltbar).
- **Startet von selbst** mit dem Auto und läuft im Hintergrund; die App muss nicht geöffnet werden.
- **Keine schrillen Töne, keine Knackser, kein Rauschen** – Prüfwerkzeuge im Repository messen das automatisch.

### Die Profile

| Profil | Charakter |
|---|---|
| **Power Four** (Standard) | Kräftiger Vierzylinder, auf das schmale Drehzahlband eines Diesels abgestimmt: oben satt statt dünn. |
| **Supra** | Reihensechser im Supra-Stil: seidig und rauchig, dreht frei hoch. |
| **Flat Four** | Vierzylinder-Boxer: Ungleich lange Krümmer je Seite geben das bekannte Grummeln. |
| **Flat Six** | Sechszylinder-Boxer: kehlig und sonor, dreht frei hoch. |
| **Rally Five** | Fünfzylinder: Die ungerade Zündfolge gibt das typische Trällern, rau und kehlig. |
| **Muscle V8** | Cross-Plane-V8 mit dem typischen ungleichmäßigen Blubbern. |
| **Track V10** | Voller, dichter Zehnzylinder. |
| **Grand V12** | Seidig und mächtig, singt oben heraus. |

**Hörproben** (so, wie sie im Auto ankommen: 24 kHz mono; Leerlauf, Vollgas bis 4800 U/min, Schub, Konstantfahrt,
Teillast):
[Power Four](docs/audio/sounddrive_power_four.wav) ·
[Supra](docs/audio/sounddrive_supra.wav) ·
[Flat Four](docs/audio/sounddrive_flat_four.wav) ·
[Flat Six](docs/audio/sounddrive_flat_six.wav) ·
[Rally Five](docs/audio/sounddrive_turbo5.wav) ·
[Grand V12](docs/audio/sounddrive_v12.wav)

<details>
<summary><b>Bedienung und Einstellungen</b></summary>

- Profil und Lautstärke per Antippen wählen (den Lautstärke-Regler auch antippen oder ziehen) – große Knöpfe, zwei je
  Reihe, gut während der Fahrt zu treffen; der iDrive-Knopf und die Lautstärkeregelung des Autos bleiben unangetastet
- Lautstärke 0–100 % (100 % ist so laut wie früher 150 %: leise Passagen deutlich lauter, Spitzen begrenzt),
  **Ausprägung** (wie stark der Sound mit der Last aufmacht), Sport-Boost, stumm im Stand
- **Sound folgt dem Fahrmodus** (abschaltbar); **Schmale Ansicht** lässt Platz für das Seitenfenster der geteilten Ansicht
- **Lautstärkeknopf:** Mit CarPlay-Musik gehört der Knopf der Musik. Ohne solche Musik (Pause, Radio, Bluetooth) nimmt
  die App den Overlay-Weg; den behandelt das Auto wie eine Durchsage, senkt die Musik ab und gibt ihm den Knopf. Darum
  tritt der Motorsound dort beim Drehen kurz zur Seite (abschaltbar) und kommt 2–4 Sekunden nach dem letzten Drehen
  zurück. **Motorsound bei Radio, Bluetooth und USB** ausgeschaltet: dort bleibt er still, Radio und Knopf verhalten sich
  wie ohne die App
- **Motorsound unabhängig vom Lautstärkeknopf** (Standard: Normal): Die App liest die Lautstärke des Autos mit und
  regelt gegenläufig – der Motorsound bleibt beim Drehen gleich laut
- **Lautstärke abgleichen:** im Stand mit Musik einschalten, dann bei verschiedenen Auto-Lautstärken mit **+** und
  **−** nachstellen, bis der Motor gleich laut klingt; der Abgleich bleibt gespeichert
- **Bei Telefon/Ansagen leiser:** Telefonate, Sprachassistent, Parkpiepser und Warngongs senken den Motorsound um
  etwa 12 dB ab; Navigationsansagen bewusst nicht
- **Klang anpassen:** Bass (Dröhnen) ±6 dB und Auspuff-Bellen 50–150 % – für jedes Profil
- **Motor anpassen:** Leerlauf- und Abregeldrehzahl sowie maximales Drehmoment des eigenen Motors
- **Testsound:** 9 Sekunden Leerlauf → Vollgas → Schub, auch im Stand
- **BMW-Lautstärkeanzeige:** Beim Drehen wird genau die Stelle von BMWs Lautstärkebalken für 1,8 Sekunden durchsichtig
- **Audio-Diagnose** in klaren Worten: Gesamturteil und sechs Karten (Audio-Dienst, Daten vom Auto, Tonweg, Ton,
  Lautstärke, Start) mit Ampel und Tipp; **Technische Details** zeigt Verbindungen, Quellen, Kanäle und Ringpuffer
- **QR log** in den Einstellungen: das Log als QR-Codes zum Abfotografieren (für ein Issue ohne SSH)

</details>

<details>
<summary><b>So kommt der Ton in die Lautsprecher</b></summary>

Store-Apps haben keine Audio-Schnittstelle. Deshalb erzeugt das Tool **Sound Drive Audio** (ein kleiner Dienst auf dem
Head Unit) den Sound. Der **Tonweg** ist unter „Experten“ wählbar, Standard ist **Automatisch**:

- **In der Musik:** Solange CarPlay oder Android Auto Musik spielt, addiert der Dienst den Motorsound auf die Musik im
  gemeinsamen Speicher (SmartX-Ringpuffer), kurz bevor das Auto sie abholt. Er öffnet keinen Kanal und braucht keine
  Verbindung. Der Aufbau des Puffers wird vorher streng geprüft; passt etwas nicht, bleibt der Speicher unangetastet.
- **Overlay-Mix:** sonst. Der Motorsound liegt als eigener Kanal über der Musik, die weiterläuft, aber abgesenkt wird.
  Ton aus dem Head Unit spielt der Verstärker nur mit angemeldeter Verbindung – darum senkt das Auto Radio, Bluetooth und
  USB ab, solange der Motorsound läuft.

Die Verbindung im Audiomanager braucht im Auto rund 6 Sekunden, bis sie hörbar ist. Darum baut Sound Drive sie schon
auf, wenn das Auto aufwacht, und hält sie, solange der Motor läuft – so kommt der Ton beim Anlassen sofort. Der Player
läuft mit Echtzeit-Priorität, damit es auf einem ausgelasteten Head Unit nicht knistert. Der Overlay-Kanal ist mono.

</details>

---

## Danksagung

- [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps): Kit, Laufzeit und Build
- [Robert Nisipeanu](https://github.com/robertnisipeanu): [MGU Store](https://github.com/robertnisipeanu/mgu-store)
- Der Audiomanager-Weg folgt dem, was Moonride (JustAnotherPU),
  [M850i-amn/idrive7-apps](https://github.com/M850i-amn/idrive7-apps) und
  [loenne007/idrive-enginesound](https://github.com/loenne007/idrive-enginesound) dokumentiert haben (eigene
  Umsetzung, kein übernommener Code)
- Der Aufbau des SmartX-Ringpuffers ist aus Intels offenem Quelltext abgelesen
  ([intel/AVB-AudioModules](https://github.com/intel/AVB-AudioModules), BSD-3-Clause; eigene Umsetzung); dass CarPlay
  genau diesen Puffer benutzt, hat [NamelsMissing/mgu-apps](https://github.com/NamelsMissing/mgu-apps) beobachtet
- Die Pegelkarte folgt [TomWrks Sound](https://github.com/pnda420/sounds) 1.4.0 (pnda420, MIT-Lizenz), einem Ableger
  von Sound Drive; Werte und Aufbau übernommen und an diesen Synth angepasst
- Die Eingänge des Verstärkers haben [Vizualyse/idrive-apps](https://github.com/Vizualyse/idrive-apps) und
  [pllanaio/bmw-airplay](https://github.com/pllanaio/bmw-airplay) dokumentiert (eigene Umsetzung)

## Lizenz

[MIT](LICENSE) · [Noto Sans SC 字库许可](kit/localization/fonts/OFL-NotoSansSC.txt)
