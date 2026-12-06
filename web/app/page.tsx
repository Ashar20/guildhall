import { Ticker } from "../components/site/Ticker";
import { Hero } from "../components/site/Hero";
import { LogoStrip } from "../components/site/LogoStrip";
import { Manifesto } from "../components/site/Manifesto";
import { Principles } from "../components/site/Principles";
import { Products } from "../components/site/Products";
import { Bento } from "../components/site/Bento";
import { Architecture } from "../components/site/Architecture";
import { HowItWorks } from "../components/site/HowItWorks";
import { Live } from "../components/site/Live";
import { Audiences } from "../components/site/Audiences";
import { Faq } from "../components/site/Faq";
import { CallToAction } from "../components/site/CallToAction";
import styles from "./page.module.css";

export default function Home() {
  return (
    <main className={styles.landing}>
      <Hero />
      <Ticker />
      <LogoStrip />
      <Manifesto />
      <Principles />
      <Products />
      <Bento />
      <HowItWorks />
      <Architecture />
      <Live />
      <Audiences />
      <Faq />
      <CallToAction />
    </main>
  );
}
