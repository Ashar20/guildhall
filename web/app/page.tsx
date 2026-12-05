import { Hero } from "../components/site/Hero";
import { HowItWorks } from "../components/site/HowItWorks";
import { Live } from "../components/site/Live";
import { Audiences } from "../components/site/Audiences";
import { CallToAction } from "../components/site/CallToAction";
import styles from "./page.module.css";

export default function Home() {
  return (
    <main className={styles.landing}>
      <Hero />
      <HowItWorks />
      <Live />
      <Audiences />
      <CallToAction />
    </main>
  );
}
